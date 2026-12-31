'use strict';

// Clean-room MIT browser-side loader & IndexedDB cache for onnxruntime-web (WASM) + Neri ONNX assets.
const {
	DEFAULT_ORT_URL,
	DEFAULT_ORT_WASM_PATHS,
	ORT_CDN_BASES,
	buildMirrorDownloadUrls,
	localOnnxEnabled,
	getOnnxModelVariant,
	getDefaultOnnxModelUrl,
	getOnnxModelUrl,
	getOnnxPronUrl,
	getOrtUrl,
} = require('../config');
const { audioBuffer, mixChannels } = require('./audio');
const { defaultNeriEngine } = require('./engine');

const { startWorker } = require('./worker-client');
const ortSources = new WeakMap();
const wasmBlobs = new WeakMap();

const DB_NAME = 'lyric-aligner-onnx-cache';
const DB_VERSION = 1;
const STORE_NAME = 'blobs';
const KEY_MODEL = 'model';
const KEY_PRON = 'pron';
const KEY_ORT_JS = 'ort-js';
const KEY_ORT_WASM_SIMD = 'ort-wasm-simd';
const isValidWasmMagic = (bytes) => (
	Boolean(bytes)
	&& bytes.byteLength >= 8
	&& bytes[0] === 0x00 // \0
	&& bytes[1] === 0x61 // a
	&& bytes[2] === 0x73 // s
	&& bytes[3] === 0x6d // m
);
const getModelCacheKey = (variant = getOnnxModelVariant()) => (variant === 'fp32' ? 'model-fp32' : 'model-int8');
const getLocalModelFilenames = (variant = getOnnxModelVariant()) => (
	variant === 'fp32'
		? ['nla-t-v3-fp32.onnx', 'model.onnx']
		: ['nla-t-v3-int8.onnx', 'model.onnx']
);

const memCache = new Map();
const statusListeners = new Set();
let initPromise = null;
let loadedVariant = '';
let activeWorker = null;
const resetEngine = () => {
	activeWorker = null;
	loadedVariant = '';
	defaultNeriEngine.configure({ runMel: null, pronBuffer: null });
};
let status = {
	backend: 'none',
	workerError: '',
	state: 'idle',
	variant: getOnnxModelVariant(),
	hasModel: false,
	hasPron: false,
	ortLoaded: false,
	message: '未加载',
};

const emitStatus = (patch = {}) => {
	status = { ...status, ...patch };
	const snapshot = { ...status };
	if (patch.state && typeof betterncm !== 'undefined' && betterncm?.fs?.writeFileText) {
		try {
			const { state, backend, variant, workerError, message } = snapshot;
			const report = { time: new Date().toISOString(), warmupMs: snapshot.warmupMs, state, backend, variant, workerHost: snapshot.workerHost, workerError, message };
			Promise.resolve(betterncm.fs.writeFileText('LyricAligner-status.json', JSON.stringify(report))).catch(() => {});
		} catch (_) {}
	}
	for (const fn of statusListeners) {
		try {
			fn(snapshot);
		} catch (_) {}
	}
	return snapshot;
};

// Frequent analysis updates stay in memory and never write song data to disk.
const setAnalysisProgress = analysis => {
	if (analysis || status.analysis) emitStatus({ analysis });
};

const getLocalOnnxStatus = () => ({ ...status });

const subscribeLocalOnnxStatus = (fn) => {
	if (typeof fn !== 'function') return () => {};
	statusListeners.add(fn);
	try {
		fn(getLocalOnnxStatus());
	} catch (_) {}
	return () => statusListeners.delete(fn);
};

const openCacheDb = () => new Promise((resolve, reject) => {
	if (typeof indexedDB === 'undefined' || !indexedDB?.open) {
		resolve(null);
		return;
	}
	try {
		const req = indexedDB.open(DB_NAME, DB_VERSION);
		req.onupgradeneeded = () => {
			const db = req.result;
			if (!db.objectStoreNames.contains(STORE_NAME)) {
				db.createObjectStore(STORE_NAME);
			}
		};
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
	} catch (err) {
		reject(err);
	}
});

const toUint8 = (data) => {
	if (!data) return null;
	if (data instanceof Uint8Array) return data;
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	if (ArrayBuffer.isView(data)) {
		return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
	}
	// Cross-realm ArrayBuffer (e.g. Node vm context)
	if (typeof data.byteLength === 'number' && data.byteLength > 0) {
		try {
			return new Uint8Array(data);
		} catch (_) {}
	}
	return null;
};

const cacheGet = async (key) => {
	try {
		const db = await openCacheDb();
		if (!db) return memCache.get(key) || null;
		return await new Promise((resolve, reject) => {
			const tx = db.transaction(STORE_NAME, 'readonly');
			const req = tx.objectStore(STORE_NAME).get(key);
			req.onsuccess = () => {
				db.close();
				resolve(toUint8(req.result));
			};
			req.onerror = () => {
				db.close();
				reject(req.error || new Error('IndexedDB get failed'));
			};
		});
	} catch (_) {
		return memCache.get(key) || null;
	}
};

const cachePut = async (key, raw) => {
	const bytes = toUint8(raw);
	if (!bytes || !bytes.byteLength) return false;
	memCache.set(key, bytes);
	try {
		const db = await openCacheDb();
		if (!db) return true;
		return await new Promise((resolve, reject) => {
			const tx = db.transaction(STORE_NAME, 'readwrite');
			const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
			const req = tx.objectStore(STORE_NAME).put(copy, key);
			req.onsuccess = () => {
				db.close();
				resolve(true);
			};
			req.onerror = () => {
				db.close();
				reject(req.error || new Error('IndexedDB put failed'));
			};
		});
	} catch (_) {
		return true;
	}
};

const cacheHas = async (key) => {
	if (memCache.has(key)) return true;
	const hit = await cacheGet(key);
	return Boolean(hit && hit.byteLength > 0);
};

const cacheDelete = async (key) => {
	memCache.delete(key);
	try {
		const db = await openCacheDb();
		if (!db) return;
		await new Promise((resolve) => {
			const tx = db.transaction(STORE_NAME, 'readwrite');
			const req = tx.objectStore(STORE_NAME).delete(key);
			req.onsuccess = () => {
				db.close();
				resolve();
			};
			req.onerror = () => {
				db.close();
				resolve();
			};
		});
	} catch (_) {}
};

const cacheClear = async () => {
	memCache.clear();
	try {
		const db = await openCacheDb();
		if (!db) return;
		await new Promise((resolve) => {
			const tx = db.transaction(STORE_NAME, 'readwrite');
			const req = tx.objectStore(STORE_NAME).clear();
			req.onsuccess = () => {
				db.close();
				resolve();
			};
			req.onerror = () => {
				db.close();
				resolve();
			};
		});
	} catch (_) {}
};

const refreshLocalOnnxCacheStatus = async () => {
	const variant = getOnnxModelVariant();
	const modelKey = getModelCacheKey(variant);
	const [hasModel, hasPron] = await Promise.all([
		cacheHas(modelKey),
		cacheHas(KEY_PRON),
	]);
	const ortLoaded = Boolean(typeof window !== 'undefined' && window?.ort?.InferenceSession);
	const ready = defaultNeriEngine.isReady() && loadedVariant === variant;
	const variantLabel = variant === 'fp32' ? '标准版' : '轻量版';
	if (status.variant === variant && (status.state === 'loading' || status.state === 'error')) {
		return emitStatus({ hasModel, hasPron, ortLoaded });
	}
	if (ready) {
		return emitStatus({ state: 'ready', variant, hasModel, hasPron, ortLoaded, message: `${variantLabel}模型已就绪，播放时自动逐字对齐` });
	}
	let message = `点击「下载 / 加载」自动获取${variantLabel}模型与发音词典`;
	if (hasModel && hasPron) message = `${variantLabel}模型和发音词典已就绪，点击「下载 / 加载」即可启用`;
	else if (hasModel) message = `已缓存${variantLabel}模型，点击「下载 / 加载」获取发音词典`;
	else if (hasPron) message = `已缓存发音词典，点击「下载 / 加载」获取${variantLabel}模型`;
	return emitStatus({
		state: status.state === 'loading' ? 'loading' : 'idle',
		variant,
		hasModel,
		hasPron,
		ortLoaded,
		message,
	});
};

const safeHost = (url) => {
	try {
		return new URL(url).host || url;
	} catch (_) {
		return String(url ?? '').slice(0, 48);
	}
};

const LOCAL_MODELS_DIR = 'LyricAligner-models';
const LOCAL_MODEL_FILENAMES = ['nla-t-v3-int8.onnx', 'nla-t-v3-fp32.onnx', 'model.onnx'];
const LOCAL_PRON_FILENAMES = ['nla-pron-v3.bin', 'pron.bin'];

const readBetterncmLocalBinary = async (relPath) => {
	if (typeof betterncm === 'undefined' || !betterncm?.fs) return null;
	try {
		if (typeof betterncm.fs.exists === 'function') {
			const ok = await betterncm.fs.exists(relPath);
			if (!ok) return null;
		}
		if (typeof betterncm.fs.readFile === 'function') {
			const data = await betterncm.fs.readFile(relPath);
			if (!data) return null;
			if (typeof data.arrayBuffer === 'function') {
				const buf = await data.arrayBuffer();
				const bytes = toUint8(buf);
				return (bytes && bytes.byteLength > 0) ? bytes : null;
			}
			const bytes = toUint8(data);
			return (bytes && bytes.byteLength > 0) ? bytes : null;
		}
	} catch (_) {}
	return null;
};

const readLocalAssetFromBetterNcm = async (candidates, validate) => {
	for (const name of candidates) {
		const bytes = await readBetterncmLocalBinary(`${LOCAL_MODELS_DIR}/${name}`);
		if (bytes && bytes.byteLength > 0 && (!validate || validate(bytes))) {
			return { name, bytes };
		}
	}
	return null;
};

const evalOrtScriptText = (code) => {
	if (!code || typeof code !== 'string') return false;
	// ort.min.js v1.17.3 uses top-level `var ort = ...`, so return it explicitly from Function scope.
	const fn = new Function(`${code}\n;return typeof ort !== 'undefined' ? ort : (typeof globalThis !== 'undefined' ? globalThis.ort : undefined);`);
	const mod = fn.call(typeof window !== 'undefined' ? window : globalThis);
	if (mod && mod.InferenceSession) {
		ortSources.set(mod, code);
		if (typeof window !== 'undefined') window.ort = mod;
		return true;
	}
	return Boolean(typeof window !== 'undefined' && window?.ort?.InferenceSession);
};

const tryLoadLocalOrtWeb = async () => {
	if (typeof betterncm === 'undefined' || !betterncm?.fs) return null;
	try {
		const ortRel = `${LOCAL_MODELS_DIR}/ort.min.js`;
		if (typeof betterncm.fs.exists === 'function' && !(await betterncm.fs.exists(ortRel))) {
			return null;
		}
		if (typeof betterncm.fs.readFileText !== 'function') return null;
		const code = await betterncm.fs.readFileText(ortRel);
		if (!code || !evalOrtScriptText(code)) return null;
		const ort = window.ort;
		let wasmMap = null;
		if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof Blob === 'function') {
			const simdBytes = await readBetterncmLocalBinary(`${LOCAL_MODELS_DIR}/ort-wasm-simd.wasm`);
			const baseBytes = await readBetterncmLocalBinary(`${LOCAL_MODELS_DIR}/ort-wasm.wasm`);
			if (simdBytes || baseBytes) {
				wasmMap = {};
				if (simdBytes) {
					wasmBlobs.set(ort, new Blob([simdBytes], { type: 'application/wasm' }));
					wasmMap['ort-wasm-simd.wasm'] = URL.createObjectURL(new Blob([simdBytes], { type: 'application/wasm' }));
				}
				if (baseBytes) {
					wasmMap['ort-wasm.wasm'] = URL.createObjectURL(new Blob([baseBytes], { type: 'application/wasm' }));
				}
			}
		}
		if (wasmMap && ort.env?.wasm) {
			ort.env.wasm.wasmPaths = wasmMap;
		} else if (typeof betterncm.fs.mountDir === 'function') {
			const mounted = await betterncm.fs.mountDir(LOCAL_MODELS_DIR);
			if (mounted && ort.env?.wasm) {
				ort.env.wasm.wasmPaths = mounted.endsWith('/') ? mounted : mounted + '/';
			}
		}
		if (ort.env?.wasm) {
			ort.env.wasm.numThreads = 1;
			ort.env.wasm.simd = true;
		}
		return ort;
	} catch (_) {
		return null;
	}
};

const loadScriptOnce = (src) => new Promise((resolve, reject) => {
	const script = document.createElement('script');
	script.src = src;
	script.async = true;
	script.onload = () => resolve();
	script.onerror = () => reject(new Error(`脚本加载失败: ${safeHost(src)}`));
	document.head.appendChild(script);
});

const fetchScriptText = async (src, timeoutMs = 20000) => {
	const fn = typeof fetch === 'function' ? fetch : null;
	if (!fn) throw new Error('当前环境无可用 fetch');
	const controller = typeof AbortController === 'function' ? new AbortController() : null;
	const timer = (controller && typeof setTimeout === 'function' && timeoutMs > 0)
		? setTimeout(() => controller.abort(), timeoutMs)
		: null;
	try {
		const resp = await fn(src, { cache: 'force-cache', ...(controller ? { signal: controller.signal } : {}) });
		if (!resp || !resp.ok) throw new Error(`HTTP ${resp?.status ?? 'error'}`);
		const text = await resp.text();
		if (!text || text.length < 1000) throw new Error('脚本内容异常');
		return text;
	} finally {
		if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
	}
};

const loadOrtWeb = async ({ ortUrl = getOrtUrl(), wasmPaths = DEFAULT_ORT_WASM_PATHS, fetchImpl, forceDownload = false } = {}) => {
	let ort = (typeof window !== 'undefined' && window?.ort) ? window.ort : null;
	if (!ort?.InferenceSession) {
		const localOrt = await tryLoadLocalOrtWeb();
		if (localOrt) return localOrt;

		const customUrl = String(ortUrl ?? '').trim();
		const jsCandidates = [];
		const wasmCandidates = [];
		if (customUrl && customUrl !== DEFAULT_ORT_URL) {
			const base = wasmPaths || customUrl.replace(/[^/]+$/, '');
			jsCandidates.push(customUrl);
			wasmCandidates.push((base.endsWith('/') ? base : base + '/') + 'ort-wasm-simd.wasm');
		}
		for (const base of ORT_CDN_BASES) {
			const b = base.endsWith('/') ? base : base + '/';
			if (!jsCandidates.includes(b + 'ort.min.js')) jsCandidates.push(b + 'ort.min.js');
			if (!wasmCandidates.includes(b + 'ort-wasm-simd.wasm')) wasmCandidates.push(b + 'ort-wasm-simd.wasm');
		}

		// 1. Load & persist ort.min.js in IndexedDB
		const cachedJsBytes = forceDownload ? null : await cacheGet(KEY_ORT_JS);
		if (cachedJsBytes && cachedJsBytes.byteLength >= 1000) {
			try {
				const code = new TextDecoder('utf-8').decode(cachedJsBytes);
				if (evalOrtScriptText(code)) ort = window.ort;
			} catch (_) {}
		}
		if (!ort?.InferenceSession) {
			let lastErr = null;
			try {
				const jsBytes = await downloadFromCandidateUrls(jsCandidates, fetchImpl, {
					label: '运行脚本',
					localFilename: 'ort.min.js',
					validate: (b) => b.byteLength >= 1000,
					allowText: true,
					connectTimeoutMs: 15000,
					stallTimeoutMs: 25000,
				});
				const code = new TextDecoder('utf-8').decode(jsBytes);
				if (evalOrtScriptText(code)) {
					ort = window.ort;
					await cachePut(KEY_ORT_JS, jsBytes);
				}
			} catch (err) {
				lastErr = err;
			}
			if (!ort?.InferenceSession && typeof document !== 'undefined' && document?.head && typeof document.createElement === 'function') {
				for (const scriptUrl of jsCandidates) {
					try {
						emitStatus({ state: 'loading', message: '正在加载运行脚本…' });
						await loadScriptOnce(scriptUrl);
						if (window.ort?.InferenceSession) {
							ort = window.ort;
							ortSources.set(ort, { url: scriptUrl });
							break;
						}
					} catch (err) {
						lastErr = err;
					}
				}
			}
			if (!ort?.InferenceSession) {
				throw lastErr || new Error('onnxruntime-web 加载失败（所有镜像均不可用）');
			}
		}

		// 2. Load & persist ort-wasm-simd.wasm in IndexedDB and expose via Blob URL
		let wasmConfigured = false;
		if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof Blob === 'function') {
			let wasmBytes = forceDownload ? null : await cacheGet(KEY_ORT_WASM_SIMD);
			if (!wasmBytes || !isValidWasmMagic(wasmBytes)) {
				wasmBytes = forceDownload ? null : await readBetterncmLocalBinary(`${LOCAL_MODELS_DIR}/ort-wasm-simd.wasm`);
				if (wasmBytes && isValidWasmMagic(wasmBytes)) {
					await cachePut(KEY_ORT_WASM_SIMD, wasmBytes);
				} else {
					wasmBytes = null;
				}
			}
			if (!wasmBytes) {
				wasmBytes = await downloadFromCandidateUrls(wasmCandidates, fetchImpl, {
					label: '运行组件',
					localFilename: 'ort-wasm-simd.wasm',
					validate: isValidWasmMagic,
					connectTimeoutMs: 15000,
					stallTimeoutMs: 30000,
				});
				await cachePut(KEY_ORT_WASM_SIMD, wasmBytes);
			}
			if (wasmBytes && isValidWasmMagic(wasmBytes) && ort.env?.wasm) {
				const blob = new Blob([wasmBytes], { type: 'application/wasm' });
				wasmBlobs.set(ort, blob);
				const blobUrl = URL.createObjectURL(blob);
				ort.env.wasm.wasmPaths = {
					'ort-wasm-simd.wasm': blobUrl,
					'ort-wasm.wasm': blobUrl,
				};
				wasmConfigured = true;
			}
		}

		if (ort.env?.wasm) {
			ort.env.wasm.numThreads = 1;
			ort.env.wasm.simd = true;
			if (!wasmConfigured) {
				ort.env.wasm.wasmPaths = wasmPaths || ORT_CDN_BASES[0];
			}
		}
		return ort;
	}
	if (ort.env?.wasm) {
		// Safe defaults for Chromium 91 without SharedArrayBuffer / COOP-COEP headers
		ort.env.wasm.numThreads = 1;
		ort.env.wasm.simd = true;
		if (wasmPaths && !ort.env.wasm.wasmPaths) {
			ort.env.wasm.wasmPaths = wasmPaths;
		}
	}
	return ort;
};

const looksLikeHtml = (bytes) => {
	if (!bytes || bytes.byteLength < 6) return false;
	const head = String.fromCharCode(...Array.from(bytes.subarray(0, 16))).trimStart().toLowerCase();
	return head.startsWith('<!doc') || head.startsWith('<html') || head.startsWith('<head') || head.startsWith('<body');
};

const looksLikeJsonError = (bytes) => {
	if (!bytes || !bytes.byteLength) return false;
	const limit = Math.min(bytes.byteLength, 32);
	for (let i = 0; i < limit; i += 1) {
		const c = bytes[i];
		if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) continue;
		return c === 0x7b || c === 0x5b; // '{' or '['
	}
	return false;
};

const isValidOnnxModelBytes = (bytes, { minBytes = 500 * 1024 } = {}) => (
	Boolean(bytes)
	&& bytes.byteLength >= minBytes
	&& !looksLikeHtml(bytes)
	&& !looksLikeJsonError(bytes)
);

const downloadViaBetterncmCurl = async (candidates, localFilename, { validate, label = '资源' } = {}) => {
	if (typeof betterncm === 'undefined' || typeof betterncm?.app?.exec !== 'function' || typeof betterncm?.fs?.readFile !== 'function') {
		return null;
	}
	if (!/^[A-Za-z0-9._-]+$/.test(String(localFilename || ''))) return null;
	let dataPath = 'C:\\betterncm';
	try {
		if (typeof betterncm.app.getDataPath === 'function') {
			const got = String((await betterncm.app.getDataPath()) || '').trim();
			if (got) dataPath = got;
		}
	} catch (_) {}
	dataPath = dataPath.replace(/\//g, '\\').replace(/\\+$/, '');
	if (/["&|<>^`%]/.test(dataPath)) return null;
	const absDir = `${dataPath}\\${LOCAL_MODELS_DIR}`;
	const absFinal = `${absDir}\\${localFilename}`;
	const absTmp = `${absFinal}.tmp`;
	const absDone = `${absFinal}.done`;
	const relFinal = `${LOCAL_MODELS_DIR}/${localFilename}`;
	const relTmp = `${relFinal}.tmp`;
	const relDone = `${relFinal}.done`;
	try { await betterncm.fs.mkdir?.(LOCAL_MODELS_DIR); } catch (_) {}

	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	const cleanup = async () => {
		try { await betterncm.fs.remove?.(relTmp); } catch (_) {}
		try { await betterncm.fs.remove?.(relDone); } catch (_) {}
	};

	for (const cand of candidates) {
		if (!/^https:\/\/[^\s"&|<>^`%]+$/.test(cand)) continue;
		const host = safeHost(cand);
		emitStatus({ state: 'loading', message: `正在通过系统下载${label} (${host})…` });
		await cleanup();
		const cmd = `cmd /c mkdir "${absDir}" 2>nul & (curl.exe -fSL --connect-timeout 15 --max-time 180 -o "${absTmp}" "${cand}" && move /y "${absTmp}" "${absFinal}" >nul && echo ok>"${absDone}" || echo fail>"${absDone}")`;
		try {
			betterncm.app.exec(cmd, false, true);
		} catch (_) {
			continue;
		}
		const deadline = Date.now() + 185000;
		let finished = false;
		while (Date.now() < deadline) {
			await sleep(500);
			try {
				if (typeof betterncm.fs.exists === 'function' && await betterncm.fs.exists(relDone)) {
					finished = true;
					break;
				}
			} catch (_) {}
		}
		if (finished) {
			const bytes = await readBetterncmLocalBinary(relFinal);
			await cleanup();
			if (bytes && bytes.byteLength > 0 && !looksLikeHtml(bytes) && (typeof validate !== 'function' || validate(bytes))) {
				return bytes;
			}
		} else {
			await cleanup();
		}
	}
	return null;
};

const downloadFromCandidateUrls = async (candidates, fetchImpl, { validate, label = '资源', localFilename = '', allowText = false, connectTimeoutMs = 15000, stallTimeoutMs = 30000 } = {}) => {
	const fn = fetchImpl || (typeof fetch === 'function' ? fetch : null);
	if (!Array.isArray(candidates) || !candidates.length) throw new Error(`未配置${label} URL`);

	const errors = [];
	if (fn) {
		for (const cand of candidates) {
			const host = safeHost(cand);
			emitStatus({ state: 'loading', message: `正在下载${label} (${host})…` });
			const controller = typeof AbortController === 'function' ? new AbortController() : null;
			let timer = (controller && typeof setTimeout === 'function' && connectTimeoutMs > 0)
				? setTimeout(() => controller.abort(), connectTimeoutMs)
				: null;
			const resetTimer = (ms) => {
				if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
				timer = (controller && typeof setTimeout === 'function' && ms > 0)
					? setTimeout(() => controller.abort(), ms)
					: null;
			};
			try {
				const resp = await fn(cand, {
					cache: 'no-store',
					...(controller ? { signal: controller.signal } : {}),
				});
				if (!resp || !resp.ok) {
					errors.push(`${host}: HTTP ${resp?.status ?? 'error'}`);
					continue;
				}
				let bytes = null;
				if (resp.body && typeof resp.body.getReader === 'function') {
					const total = Number(resp.headers?.get?.('content-length') || 0);
					const reader = resp.body.getReader();
					const chunks = [];
					let received = 0;
					let lastProgressAt = 0;
					while (true) {
						resetTimer(stallTimeoutMs);
						const { done, value } = await reader.read();
						if (done) break;
						const chunk = toUint8(value);
						if (chunk && chunk.byteLength > 0) {
							chunks.push(chunk);
							received += chunk.byteLength;
							const now = Date.now();
							if (now - lastProgressAt >= 250) {
								lastProgressAt = now;
								const gotMb = (received / 1048576).toFixed(1);
								emitStatus({
									state: 'loading',
									message: total > 0
										? `正在下载${label} (${gotMb} / ${(total / 1048576).toFixed(1)} MB)…`
										: `正在下载${label} (${gotMb} MB)…`,
								});
							}
						}
					}
					const merged = new Uint8Array(received);
					let offset = 0;
					for (const ch of chunks) {
						merged.set(ch, offset);
						offset += ch.byteLength;
					}
					bytes = merged;
				} else {
					resetTimer(180000);
					const buf = await resp.arrayBuffer();
					bytes = toUint8(buf);
				}
				if (!bytes || !bytes.byteLength) {
					errors.push(`${host}: 返回空文件`);
					continue;
				}
				if (looksLikeHtml(bytes) || (!allowText && looksLikeJsonError(bytes)) || (typeof validate === 'function' && !validate(bytes))) {
					errors.push(`${host}: 返回无效内容`);
					continue;
				}
				return bytes;
			} catch (err) {
				errors.push(err?.name === 'AbortError'
					? `${host}: 超时`
					: `${host}: ${err?.message || '连接失败'}`);
			} finally {
				if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
			}
		}
	} else {
		errors.push('无可用 fetch');
	}

	if (!fetchImpl && localFilename) {
		const nativeBytes = await downloadViaBetterncmCurl(candidates, localFilename, { validate, label });
		if (nativeBytes) return nativeBytes;
	}
	throw new Error(`${label}下载失败（已尝试 ${candidates.length} 个源）：${errors.slice(0, 3).join(' | ')}`);
};

const downloadBinary = async (url, fetchImpl, opts = {}) => (
	downloadFromCandidateUrls(buildMirrorDownloadUrls(url), fetchImpl, opts)
);

const isValidPronMagic = (bytes) => (
	Boolean(bytes)
	&& bytes.byteLength >= 8
	&& bytes[0] === 0x4e // N
	&& bytes[1] === 0x50 // P
	&& bytes[2] === 0x52 // R
	&& bytes[3] === 0x31 // 1
);

const importLocalOnnxAsset = async (kind, arrayBuffer) => {
	const bytes = toUint8(arrayBuffer);
	if (!bytes || !bytes.byteLength) {
		throw new Error('文件内容为空');
	}
	if (kind === KEY_PRON && !isValidPronMagic(bytes)) {
		throw new Error('发音表格式无效（需要 NPR1 / nla-pron-v3.bin）');
	}
	if (kind !== KEY_MODEL && kind !== KEY_PRON) {
		throw new Error(`未知资源类型: ${kind}`);
	}
	const targetKey = kind === KEY_MODEL ? getModelCacheKey(getOnnxModelVariant()) : kind;
	await cachePut(targetKey, bytes);
	await refreshLocalOnnxCacheStatus();
	if (localOnnxEnabled() && (await cacheHas(getModelCacheKey(getOnnxModelVariant()))) && (await cacheHas(KEY_PRON))) {
		await initLocalOnnxEngine();
	}
	return getLocalOnnxStatus();
};

const initLocalOnnxEngine = ({ forceDownload = false, fetchImpl, ortUrl, wasmPaths, variant } = {}) => {
	if (initPromise) return initPromise;
	const activeVariant = variant === 'fp32' ? 'fp32' : (variant === 'int8' ? 'int8' : getOnnxModelVariant());
	const modelKey = getModelCacheKey(activeVariant);
	const variantLabel = activeVariant === 'fp32' ? '标准版模型' : '轻量版模型';
	initPromise = (async () => {
		try {
			emitStatus({ state: 'loading', warmupMs: null, workerError: '', variant: activeVariant, message: `正在准备${variantLabel}…` });
			const minModelBytes = fetchImpl ? 4 : 500 * 1024;
			let modelBytes = forceDownload ? null : await cacheGet(modelKey);
			if (modelBytes && !isValidOnnxModelBytes(modelBytes, { minBytes: minModelBytes })) {
				await cacheDelete(modelKey);
				modelBytes = null;
			}
			if (!modelBytes || !modelBytes.byteLength) {
				const localModel = forceDownload ? null : await readLocalAssetFromBetterNcm(
					getLocalModelFilenames(activeVariant),
					(b) => isValidOnnxModelBytes(b, { minBytes: minModelBytes }),
				);
				if (localModel) {
					modelBytes = localModel.bytes;
					await cachePut(modelKey, modelBytes);
					emitStatus({ state: 'loading', variant: activeVariant, hasModel: true, message: `已找到本地${variantLabel}` });
				} else {
					const modelUrl = (variant && variant !== getOnnxModelVariant())
						? getDefaultOnnxModelUrl(activeVariant)
						: getOnnxModelUrl();
					if (!modelUrl) {
						emitStatus({ state: 'error', variant: activeVariant, hasModel: false, message: '请先导入模型文件，或在下方填写下载地址' });
						return false;
					}
					modelBytes = await downloadBinary(modelUrl, fetchImpl, {
						label: variantLabel,
						localFilename: activeVariant === 'fp32' ? 'nla-t-v3-fp32.onnx' : 'nla-t-v3-int8.onnx',
						validate: (b) => isValidOnnxModelBytes(b, { minBytes: minModelBytes }),
					});
					await cachePut(modelKey, modelBytes);
				}
			}
			emitStatus({ variant: activeVariant, hasModel: true });

			let pronBytes = forceDownload ? null : await cacheGet(KEY_PRON);
			if (!pronBytes || !pronBytes.byteLength) {
				const localPron = forceDownload ? null : await readLocalAssetFromBetterNcm(LOCAL_PRON_FILENAMES, isValidPronMagic);
				if (localPron) {
					pronBytes = localPron.bytes;
					await cachePut(KEY_PRON, pronBytes);
					emitStatus({ state: 'loading', variant: activeVariant, hasPron: true, message: '已找到本地发音词典' });
				} else {
					const pronUrl = getOnnxPronUrl();
					pronBytes = await downloadBinary(pronUrl, fetchImpl, {
						label: '发音词典',
						localFilename: 'nla-pron-v3.bin',
						validate: isValidPronMagic,
					});
					await cachePut(KEY_PRON, pronBytes);
				}
			}
			emitStatus({ variant: activeVariant, hasPron: true, state: 'loading', message: '正在加载运行组件…' });

			const ort = await loadOrtWeb({ ortUrl, wasmPaths, fetchImpl, forceDownload });
			emitStatus({ variant: activeVariant, ortLoaded: true, state: 'loading', message: '正在启动对齐引擎…' });
			// A pre-existing page runtime cannot be cloned into the worker.
			const source = ortSources.get(ort) || { url: ortUrl || getOrtUrl() };
			let worker;
			for (let attempt = 1; attempt <= 2; attempt++) {
				try {
					worker = await startWorker(source, ort.env.wasm.wasmPaths, modelBytes, pronBytes, err => {
						if (!activeWorker || activeWorker !== worker) return;
						resetEngine();
						emitStatus({ state: 'error', backend: 'none', workerHost: '', workerError: err.message,
							message: 'Worker 已停止，已停用模型推理。可手动重试。' });
					}, wasmBlobs.get(ort), () => {
						emitStatus({ state: 'loading', message: `正在后台预热${variantLabel}…` });
					});
					break;
				} catch (err) {
					const workerError = String(err?.message || err);
					if (attempt === 1) {
						emitStatus({ state: 'loading', workerError, message: 'Worker 启动失败，正在重试（2/2）…' });
						if (typeof setTimeout === 'function') await new Promise(resolve => setTimeout(resolve, 300));
						continue;
					}
					resetEngine();
					// Only explicit model parse errors justify evicting cached weights.
					const corrupt = /protobuf parsing failed|invalid protobuf|failed to parse (?:the )?model/i.test(workerError);
					if (corrupt) await cacheDelete(modelKey);
					emitStatus({ state: 'error', backend: 'none', workerHost: '', workerError, hasModel: !corrupt,
						message: corrupt ? '模型文件损坏，已自动清理缓存，请重新加载。'
							: 'Worker 两次启动失败，已停用模型推理。仍可使用音素预测和外部歌词源。' });
					return false;
				}
			}
			defaultNeriEngine.configure({ worker, runMel: null, pronBuffer: null });
			activeWorker = worker;
			loadedVariant = activeVariant;
			emitStatus({
				state: 'ready',
				backend: 'worker',
				workerError: '',
				workerHost: worker.host,
				warmupMs: worker.warmupMs,
				variant: activeVariant,
				hasModel: true,
				hasPron: true,
				ortLoaded: true,
				message: `${variantLabel}已就绪，播放时自动逐字对齐`,
			});
			return true;
		} catch (err) {
			emitStatus({
				state: 'error',
				variant: activeVariant,
				message: err?.message ? `模型加载失败：${err.message}` : '模型加载失败',
			});
			return false;
		} finally {
			initPromise = null;
		}
	})();
	return initPromise;
};

const clearLocalOnnxCache = async () => {
	await cacheClear();
	resetEngine();
	return emitStatus({
		state: 'idle',
		backend: 'none', workerHost: '', workerError: '', warmupMs: null, analysis: null,
		variant: getOnnxModelVariant(),
		hasModel: false,
		hasPron: false,
		message: '模型缓存已清空',
	});
};

const decodeAudioChannels = async (arrayBuffer, consume = false) => {
	const Ctx = (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext))
		|| (typeof AudioContext !== 'undefined' ? AudioContext : null);
	// Decoding does not need an output device. Let the browser's audio
	// decoder resample to 16 kHz without opening a playback stream.
	const Offline = typeof window !== 'undefined' && (window.OfflineAudioContext || window.webkitOfflineAudioContext);
	let ctx;
	if (Offline) {
		try { ctx = new Offline(1, 1, 16000); } catch (_) {}
	}
	if (!ctx) {
		if (!Ctx) throw new Error('当前环境不支持 AudioContext 解码');
		try { ctx = new Ctx({ sampleRate: 16000 }); }
		catch (_) { ctx = new Ctx(); }
	}
	try {
		const audioBuf = await ctx.decodeAudioData(audioBuffer(arrayBuffer, consume));
		const planes = Array.from({ length: audioBuf.numberOfChannels || 1 }, (_, c) => audioBuf.getChannelData(c));
		return { planes, sampleRate: audioBuf.sampleRate };
	} finally {
		try {
			await ctx.close?.();
		} catch (_) {}
	}
};

// Keep the public, non-consuming helper compatible with existing callers.
const decodeAudioTo16kMono = async bytes => {
	const { planes, sampleRate } = await decodeAudioChannels(bytes);
	return mixChannels(planes, sampleRate);
};

module.exports = {
	setAnalysisProgress,
	decodeAudioChannels,
	getLocalOnnxStatus,
	subscribeLocalOnnxStatus,
	refreshLocalOnnxCacheStatus,
	loadOrtWeb,
	importLocalOnnxAsset,
	initLocalOnnxEngine,
	clearLocalOnnxCache,
	decodeAudioTo16kMono,
};
