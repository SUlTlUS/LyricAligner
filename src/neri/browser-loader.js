'use strict';

// Clean-room MIT browser-side loader & IndexedDB cache for bundled onnxruntime-web (WASM) + Neri ONNX assets.
const {
	ASSET_SHA256,
	buildMirrorDownloadUrls,
	localOnnxEnabled,
	getOnnxModelVariant,
	getDefaultOnnxModelUrl,
	getOnnxModelUrl,
	getOnnxPronUrl,
	readSetting,
	writeSetting,
} = require('../config');
const { audioBuffer, mixChannels } = require('./audio');
const { defaultNeriEngine } = require('./engine');
const { startWorker } = require('./worker-client');

const DB_NAME = 'lyric-aligner-onnx-cache';
const DB_VERSION = 2;
const STORE_NAME = 'blobs';
const KEY_MODEL = 'model';
const KEY_PRON = 'pron-v1';
const getModelCacheKey = (variant = getOnnxModelVariant()) => (variant === 'fp32' ? 'model-fp32-v1' : 'model-int8-v1');
const VALID_CACHE_KEYS = new Set(['model-int8-v1', 'model-fp32-v1', 'pron-v1']);
const MAX_CACHE_ENTRY_BYTES = 16 * 1024 * 1024;
const getLocalModelFilenames = (variant = getOnnxModelVariant()) => (
	variant === 'fp32'
		? ['nla-t-v3-fp32.onnx', 'model.onnx']
		: ['nla-t-v3-int8.onnx', 'model.onnx']
);

const SHA256_K = new Uint32Array([
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const sha256PureJs = (bytes) => {
	const len = bytes.byteLength;
	const bitLen = len * 8;
	const paddedLen = Math.ceil((len + 9) / 64) * 64;
	const buf = new Uint8Array(paddedLen);
	buf.set(bytes, 0);
	buf[len] = 0x80;
	const view = new DataView(buf.buffer);
	const hi = Math.floor(bitLen / 0x100000000);
	const lo = bitLen >>> 0;
	view.setUint32(paddedLen - 8, hi, false);
	view.setUint32(paddedLen - 4, lo, false);

	let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
	let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
	const w = new Uint32Array(64);
	const ror = (x, n) => (x >>> n) | (x << (32 - n));

	for (let off = 0; off < paddedLen; off += 64) {
		for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(off + i * 4, false);
		for (let i = 16; i < 64; i += 1) {
			const s0 = ror(w[i - 15], 7) ^ ror(w[i - 15], 18) ^ (w[i - 15] >>> 3);
			const s1 = ror(w[i - 2], 17) ^ ror(w[i - 2], 19) ^ (w[i - 2] >>> 10);
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
		}
		let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
		for (let i = 0; i < 64; i += 1) {
			const S1 = ror(e, 6) ^ ror(e, 11) ^ ror(e, 25);
			const ch = (e & f) ^ (~e & g);
			const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
			const S0 = ror(a, 2) ^ ror(a, 13) ^ ror(a, 22);
			const maj = (a & b) ^ (a & c) ^ (b & c);
			const temp2 = (S0 + maj) >>> 0;
			h = g; g = f; f = e; e = (d + temp1) >>> 0;
			d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
		}
		h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
		h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
	}
	return [h0, h1, h2, h3, h4, h5, h6, h7].map((x) => x.toString(16).padStart(8, '0')).join('');
};

const sha256Hex = async (raw) => {
	const bytes = toUint8(raw) || new Uint8Array(0);
	const subtle = (typeof crypto !== 'undefined' && crypto?.subtle)
		|| (typeof globalThis !== 'undefined' && globalThis?.crypto?.subtle);
	if (subtle && typeof subtle.digest === 'function') {
		try {
			const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
			const digest = await subtle.digest('SHA-256', copy);
			return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
		} catch (_) {}
	}
	return sha256PureJs(bytes);
};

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
			} else {
				try {
					const store = req.transaction.objectStore(STORE_NAME);
					if (typeof store.getAllKeys === 'function') {
						const kReq = store.getAllKeys();
						kReq.onsuccess = () => {
							for (const k of (kReq.result || [])) {
								if (!VALID_CACHE_KEYS.has(String(k))) {
									try { store.delete(k); } catch (_) {}
								}
							}
						};
					}
				} catch (_) {}
			}
		};
		req.onsuccess = () => resolve(req.result);
		req.onblocked = () => resolve(null);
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
	if (!VALID_CACHE_KEYS.has(key)) return false;
	const bytes = toUint8(raw);
	if (!bytes || !bytes.byteLength || bytes.byteLength > MAX_CACHE_ENTRY_BYTES) return false;
	memCache.set(key, bytes);
	try {
		const db = await openCacheDb();
		if (!db) return true;
		return await new Promise((resolve, reject) => {
			const tx = db.transaction(STORE_NAME, 'readwrite');
			const store = tx.objectStore(STORE_NAME);
			const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
			const req = store.put(copy, key);
			req.onsuccess = () => {
				try {
					if (typeof store.getAllKeys === 'function') {
						const kReq = store.getAllKeys();
						kReq.onsuccess = () => {
							for (const k of (kReq.result || [])) {
								if (!VALID_CACHE_KEYS.has(String(k))) {
									try { store.delete(k); } catch (_) {}
								}
							}
							db.close();
							resolve(true);
						};
						kReq.onerror = () => {
							db.close();
							resolve(true);
						};
						return;
					}
				} catch (_) {}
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
	const ortLoaded = true;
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

const downloadFromCandidateUrls = async (candidates, fetchImpl, { validate, expectedSha256 = '', label = '资源', allowText = false, connectTimeoutMs = 15000, stallTimeoutMs = 30000 } = {}) => {
	const fn = fetchImpl || (typeof fetch === 'function' ? fetch : null);
	if (!Array.isArray(candidates) || !candidates.length) throw new Error(`未配置${label} URL`);
	const wantedHash = String(expectedSha256 || '').trim().toLowerCase();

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
				if (wantedHash) {
					const actualHash = await sha256Hex(bytes);
					if (actualHash !== wantedHash) {
						errors.push(`${host}: SHA-256 校验失败`);
						continue;
					}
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
	if (bytes.byteLength > MAX_CACHE_ENTRY_BYTES) {
		throw new Error('文件体积超过 16 MB 上限');
	}
	if (kind === KEY_PRON && !isValidPronMagic(bytes)) {
		throw new Error('发音表格式无效（需要 NPR1 / nla-pron-v3.bin）');
	}
	if (kind !== KEY_MODEL && kind !== 'pron') {
		throw new Error(`未知资源类型: ${kind}`);
	}
	const targetKey = kind === KEY_MODEL ? getModelCacheKey(getOnnxModelVariant()) : KEY_PRON;
	await cachePut(targetKey, bytes);
	writeSetting(`manual-${targetKey}`, '1');
	await refreshLocalOnnxCacheStatus();
	if (localOnnxEnabled() && (await cacheHas(getModelCacheKey(getOnnxModelVariant()))) && (await cacheHas(KEY_PRON))) {
		await initLocalOnnxEngine({ allowDownload: false });
	}
	return getLocalOnnxStatus();
};

const initLocalOnnxEngine = ({ forceDownload = false, allowDownload = true, verifySha256, fetchImpl, wasmPaths, variant } = {}) => {
	if (initPromise) return initPromise;
	const activeVariant = variant === 'fp32' ? 'fp32' : (variant === 'int8' ? 'int8' : getOnnxModelVariant());
	const modelKey = getModelCacheKey(activeVariant);
	const variantLabel = activeVariant === 'fp32' ? '标准版模型' : '轻量版模型';
	const hasCustomModelUrl = Boolean(String(readSetting('onnx-model-url', '') || '').trim()) && !(variant && variant !== getOnnxModelVariant());
	const hasCustomPronUrl = Boolean(String(readSetting('onnx-pron-url', '') || '').trim());
	const isManualModel = !forceDownload && readSetting(`manual-${modelKey}`, '') === '1';
	const isManualPron = !forceDownload && readSetting(`manual-${KEY_PRON}`, '') === '1';
	const enforceModelHash = typeof verifySha256 === 'boolean' ? verifySha256 : (!fetchImpl && !hasCustomModelUrl);
	const enforcePronHash = typeof verifySha256 === 'boolean' ? verifySha256 : (!fetchImpl && !hasCustomPronUrl);
	initPromise = (async () => {
		try {
			if (allowDownload) {
				emitStatus({ state: 'loading', warmupMs: null, workerError: '', variant: activeVariant, message: `正在准备${variantLabel}…` });
			}
			const minModelBytes = fetchImpl ? 4 : 500 * 1024;
			const expectedModelHash = enforceModelHash ? ASSET_SHA256[activeVariant] : '';
			const expectedPronHash = enforcePronHash ? ASSET_SHA256.pron : '';
			const cachedModelHash = isManualModel ? '' : expectedModelHash;
			const cachedPronHash = isManualPron ? '' : expectedPronHash;

			let modelBytes = forceDownload ? null : await cacheGet(modelKey);
			if (modelBytes && (!isValidOnnxModelBytes(modelBytes, { minBytes: minModelBytes })
				|| (cachedModelHash && (await sha256Hex(modelBytes)) !== cachedModelHash))) {
				await cacheDelete(modelKey);
				modelBytes = null;
			}
			if (!modelBytes || !modelBytes.byteLength) {
				const localModel = forceDownload ? null : await readLocalAssetFromBetterNcm(
					getLocalModelFilenames(activeVariant),
					(b) => isValidOnnxModelBytes(b, { minBytes: minModelBytes }),
				);
				if (localModel && (!expectedModelHash || (await sha256Hex(localModel.bytes)) === expectedModelHash)) {
					modelBytes = localModel.bytes;
					writeSetting(`manual-${modelKey}`, '');
					await cachePut(modelKey, modelBytes);
					emitStatus({ state: 'loading', variant: activeVariant, hasModel: true, message: `已找到本地${variantLabel}` });
				} else if (!allowDownload) {
					emitStatus({ state: 'idle', variant: activeVariant });
					await refreshLocalOnnxCacheStatus();
					return false;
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
						validate: (b) => isValidOnnxModelBytes(b, { minBytes: minModelBytes }),
						expectedSha256: expectedModelHash,
					});
					writeSetting(`manual-${modelKey}`, '');
					await cachePut(modelKey, modelBytes);
				}
			}
			emitStatus({ variant: activeVariant, hasModel: true });

			let pronBytes = forceDownload ? null : await cacheGet(KEY_PRON);
			if (pronBytes && (!isValidPronMagic(pronBytes)
				|| (cachedPronHash && (await sha256Hex(pronBytes)) !== cachedPronHash))) {
				await cacheDelete(KEY_PRON);
				pronBytes = null;
			}
			if (!pronBytes || !pronBytes.byteLength) {
				const localPron = forceDownload ? null : await readLocalAssetFromBetterNcm(LOCAL_PRON_FILENAMES, isValidPronMagic);
				if (localPron && (!expectedPronHash || (await sha256Hex(localPron.bytes)) === expectedPronHash)) {
					pronBytes = localPron.bytes;
					writeSetting(`manual-${KEY_PRON}`, '');
					await cachePut(KEY_PRON, pronBytes);
					emitStatus({ state: 'loading', variant: activeVariant, hasPron: true, message: '已找到本地发音词典' });
				} else if (!allowDownload) {
					emitStatus({ state: 'idle', variant: activeVariant });
					await refreshLocalOnnxCacheStatus();
					return false;
				} else {
					const pronUrl = getOnnxPronUrl();
					pronBytes = await downloadBinary(pronUrl, fetchImpl, {
						label: '发音词典',
						validate: isValidPronMagic,
						expectedSha256: expectedPronHash,
					});
					writeSetting(`manual-${KEY_PRON}`, '');
					await cachePut(KEY_PRON, pronBytes);
				}
			}
			emitStatus({ variant: activeVariant, hasPron: true, ortLoaded: true, state: 'loading', message: '正在启动对齐引擎…' });
			let worker;
			for (let attempt = 1; attempt <= 2; attempt++) {
				try {
					worker = await startWorker(wasmPaths, modelBytes, pronBytes, err => {
						if (!activeWorker || activeWorker !== worker) return;
						resetEngine();
						emitStatus({ state: 'error', backend: 'none', workerHost: '', workerError: err.message,
							message: 'Worker 已停止，已停用模型推理。可手动重试。' });
					}, () => {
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
	sha256Hex,
	importLocalOnnxAsset,
	initLocalOnnxEngine,
	clearLocalOnnxCache,
	decodeAudioTo16kMono,
};
