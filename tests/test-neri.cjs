'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const { bundleMain } = require('../scripts/bundle.cjs');

const MAIN_BUNDLE = bundleMain();

function createHarness(initialStorage = {}, environment = {}) {
	const storage = Object.create({
		getItem(k) { return this[k] ?? null; },
		setItem(k, v) { this[k] = v; },
		removeItem(k) { delete this[k]; },
	});
	storage['hubertfa-lyrics-amll-enabled'] = 'false';
	storage['hubertfa-lyrics-cross-platform-enabled'] = 'false';
	storage['hubertfa-lyrics-local-onnx-enabled'] = 'false';
	Object.assign(storage, initialStorage);

	const callbacks = new Map();
	const fetchCalls = [];
	const state = {
		playing: { trackFileType: 'online', resourceTrackId: 777 },
	};
	const store = { getState: () => state, subscribe() {} };
	const channel = {
		call() {},
		registerCall: {
			__rnpMultiplexer: {
				addListener(name, cb) { callbacks.set(name, cb); },
				removeListener(name) { callbacks.delete(name); },
			},
		},
	};
	const window = { setTimeout() {}, clearTimeout() {} };
	vm.runInNewContext(MAIN_BUNDLE, {
		...environment,
		window,
		channel,
		localStorage: storage,
		console,
		Blob,
		Event,
		AbortController,
		performance: { now: () => 0 },
		document: {
			dispatchEvent() {},
			getElementById: () => ({
				_reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } },
			}),
		},
		betterncm: { fs: { readFileText: () => 'test-key' } },
		fetch: async (url) => {
			fetchCalls.push(String(url));
			throw new Error(`unexpected fetch: ${url}`);
		},
	});
	return { api: window.rnpLyricAlignerBridge, storage, callbacks, fetchCalls, window, state };
}

test('neri computeLogMelWindow produces finite [80, 2000] mel with sine > silence energy', () => {
	const { api } = createHarness();
	const silent = new Float32Array(16000);
	const melSilent = api.neri.computeLogMelWindow(silent, 0, 2000);
	assert.equal(melSilent.length, 80 * 2000);
	assert.ok(melSilent.every((v) => Number.isFinite(v)));

	const sine = new Float32Array(16000);
	for (let i = 0; i < sine.length; i += 1) {
		sine[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / 16000);
	}
	const melSine = api.neri.computeLogMelWindow(sine, 0, 2000);
	assert.equal(melSine.length, 80 * 2000);
	// Frame 50 (0.5s) should have much higher energy near 440 Hz than silence
	let silentMax = -Infinity;
	let sineMax = -Infinity;
	for (let m = 0; m < 80; m += 1) {
		silentMax = Math.max(silentMax, melSilent[m * 2000 + 50]);
		sineMax = Math.max(sineMax, melSine[m * 2000 + 50]);
	}
	assert.ok(sineMax > silentMax + 2.0, `expected sine mel (${sineMax}) >> silent mel (${silentMax})`);
});

test('neri ctcForceAlign aligns deterministic synthetic phone sequence accurately', () => {
	const { api } = createHarness();
	const T = 30;
	const rawOut = new Float32Array(T * 128);
	// Default: strong blank (class 0) and silence (col 127 = -5)
	for (let t = 0; t < T; t += 1) {
		for (let c = 0; c < 127; c += 1) rawOut[t * 128 + c] = -8;
		rawOut[t * 128 + 0] = 4;
		rawOut[t * 128 + 127] = -5;
	}
	// Unit 0 ("你") phone 10 at frames 5..9 (100..200ms)
	for (let t = 5; t <= 9; t += 1) {
		rawOut[t * 128 + 0] = -4;
		rawOut[t * 128 + 10] = 6;
		rawOut[t * 128 + 127] = 5;
	}
	// Unit 1 ("好") phone 20 at frames 14..18 (280..380ms)
	for (let t = 14; t <= 18; t += 1) {
		rawOut[t * 128 + 0] = -4;
		rawOut[t * 128 + 20] = 6;
		rawOut[t * 128 + 127] = 5;
	}
	const units = [
		{ start_char: 0, end_char: 1, text: '你', phones: [10] },
		{ start_char: 1, end_char: 2, text: '好', phones: [20] },
	];
	const spans = api.neri.ctcForceAlign(rawOut, units, { lineStartMs: 1000, frameCount: T, frameMs: 20 });
	assert.equal(spans.length, 2);
	assert.equal(spans[0].start_ms, 1100);
	assert.equal(spans[0].end_ms, 1280); // bridged small 80ms gap to next unit
	assert.equal(spans[1].start_ms, 1280);
	assert.equal(spans[1].end_ms, 1380);
});

test('neri in-process engine handles alignLyrics without HTTP server requests when enabled', async () => {
	const h = createHarness({
		'hubertfa-lyrics-local-onnx-enabled': 'true',
	});
	const mockPron = {
		textToUnits: (text) => Array.from(text).map((ch, idx) => ({
			start_char: idx,
			end_char: idx + 1,
			text: ch,
			phones: [10 + idx],
		})),
	};
	let capturedMel = null;
	h.api.neri.defaultNeriEngine.configure({
		pronDict: mockPron,
		runMel: async (mel) => {
			assert.equal(mel.length, 80 * 2000);
			capturedMel = mel;
			const out = new Float32Array(1000 * 128);
			for (let t = 0; t < 1000; t += 1) {
				out[t * 128 + 0] = 4;
				out[t * 128 + 127] = -5;
			}
			for (let t = 5; t <= 12; t += 1) {
				out[t * 128 + 10] = 8;
				out[t * 128 + 127] = 5;
			}
			for (let t = 18; t <= 26; t += 1) {
				out[t * 128 + 11] = 8;
				out[t * 128 + 127] = 5;
			}
			return out;
		},
	});
	assert.equal(h.api.neri.defaultNeriEngine.isReady(), true);

	const updates = [];
	const abort = new AbortController();
	await h.api.alignLyrics({
		songId: '777',
		lines: [{ time: 0, duration: 1000, originalLyric: '你好' }],
		signal: abort.signal,
		onUpdate: (u) => updates.push(u),
	});
	const onProgress = h.callbacks.get('audioplayer.onPlayProgress');
	const onAudio = h.callbacks.get('audioplayer.onAudioData');
	onProgress(777, 0);
	const pcm = new Int16Array(48000 * 2); // 1s stereo at 48kHz
	// Put a clear 440Hz tone in the second half (0.5s..1.0s) so halving duration would shift/collapse it
	for (let f = 24000; f < 48000; f += 1) {
		const s = Math.round(12000 * Math.sin((2 * Math.PI * 440 * f) / 48000));
		pcm[f * 2] = s;
		pcm[f * 2 + 1] = s;
	}
	onAudio({ data: pcm.buffer });
	onProgress(777, 1.5);
	await new Promise((r) => setTimeout(r, 30));
	abort.abort();

	const alignFetches = h.fetchCalls.filter((u) => !u.includes('/api/plugin-cache/sync'));
	assert.equal(alignFetches.length, 0, `in-process Neri engine must not call HTTP /line or /pcm, got: ${alignFetches.join(', ')}`);
	const realUpdate = updates.find((u) => !u.source?.predicted);
	assert.ok(realUpdate, 'expected real alignment update from in-process Neri engine');
	assert.ok(realUpdate.yrc.lyric.includes('你') && realUpdate.yrc.lyric.includes('好'));
	// Verify mono 48kHz audio was NOT halved as stereo: frame 75 (0.75s) must have high energy, frame 25 (0.25s) must be silent
	assert.ok(capturedMel, 'expected runMel to be called');
	let e25 = -Infinity;
	let e75 = -Infinity;
	for (let m = 0; m < 80; m += 1) {
		e25 = Math.max(e25, capturedMel[m * 2000 + 25]);
		e75 = Math.max(e75, capturedMel[m * 2000 + 75]);
	}
	assert.ok(e75 > e25 + 2.0, `expected 0.75s frame (${e75}) >> 0.25s frame (${e25}) without channel halving`);
});

function buildMinimalPronBin() {
	const hanCount = 0xA000 - 0x3400;
	const parts = [];
	const pushU32 = (v) => {
		const b = Buffer.alloc(4);
		b.writeUInt32LE(v, 0);
		parts.push(b);
	};
	const pushBlob = (buf) => {
		pushU32(buf.length);
		parts.push(buf);
	};
	parts.push(Buffer.from('NPR1', 'ascii'));
	// Chinese: 2 syllables: 0=[], 1=[10]
	pushU32(2);
	pushBlob(Buffer.from([0, 1, 10]));
	const han = Buffer.alloc(hanCount * 2);
	han.writeUInt16LE(1, ('你'.charCodeAt(0) - 0x3400) * 2);
	han.writeUInt16LE(1, ('好'.charCodeAt(0) - 0x3400) * 2);
	parts.push(han);
	// English: 0 words, 0 spell rules
	pushU32(0);
	pushBlob(Buffer.alloc(0));
	pushBlob(Buffer.alloc(0));
	pushBlob(Buffer.alloc(0));
	pushBlob(Buffer.alloc(0));
	pushU32(0);
	pushBlob(Buffer.alloc(0));
	// Kana: 96 empty entries, empty vowels, empty j/sib
	pushBlob(Buffer.alloc(96));
	pushBlob(Buffer.alloc(0));
	pushBlob(Buffer.alloc(0));
	return Buffer.concat(parts);
}

// Run the bundled worker script in a separate VM with the test's mock ORT.
function workerEnvironment(window, base = URL) {
	const scripts = new Map();
	return {
		setTimeout, clearTimeout,
		URL: class extends base {
			static createObjectURL(blob) {
				if (blob.type !== 'text/javascript') return base.createObjectURL(blob);
				const url = super.createObjectURL(blob);
				scripts.set(url, blob);
				return url;
			}
			static revokeObjectURL(url) {
				scripts.delete(url);
				super.revokeObjectURL(url);
			}
		},
		Worker: class {
			constructor(url) {
				const self = this.scope = { postMessage: data => this.onmessage({ data }) };
				this.ready = scripts.get(url).text().then(code => {
					self.self = self;
					self.AbortController = AbortController;
					self.URL = URL;
					self.importScripts = () => { self.ort = window.ort; };
					vm.runInNewContext(code, self);
				});
			}
			postMessage(data) {
				this.ready.then(() => this.scope.onmessage({ data })).catch(err => this.onerror(err));
			}
			terminate() {}
		},
	};
}

test('worker startup retries once, preserves weights and predictions, and supports manual recovery', async () => {
	let attempts = 0;
	let mainSessions = 0;
	const environment = workerEnvironment({ ort: {
		env: { wasm: {} }, Tensor: class {},
		InferenceSession: { async create() {
			return { async run() { return { output: { data: new Float32Array(1000 * 128) } }; } };
		} },
	} });
	const h = createHarness({ 'hubertfa-lyrics-local-onnx-enabled': 'true' }, {
		...environment,
		Worker: class extends environment.Worker {
			constructor(url) {
				attempts++;
				if (attempts <= 3) throw new Error('Worker host offline');
				super(url);
			}
		},
	});
	h.window.ort = { env: { wasm: {} }, InferenceSession: { create() { mainSessions++; } } };
	const { neri } = h.api;
	const weights = new Uint8Array(512 * 1024);
	weights[0] = 8;
	await neri.importLocalOnnxAsset('model', weights.buffer);
	// Importing the last required asset automatically starts initialization.
	await neri.importLocalOnnxAsset('pron', buildMinimalPronBin());
	assert.equal(attempts, 2);
	assert.equal(mainSessions, 0);
	assert.equal(neri.defaultNeriEngine.isReady(), false);
	const status = await neri.refreshLocalOnnxCacheStatus();
	assert.equal(status.backend, 'none');
	assert.equal(status.state, 'error');
	assert.equal(status.workerError, 'Worker host offline');
	assert.equal(status.hasModel, true);
	for (const type of ['online', 'local']) {
		h.state.playing.trackFileType = type;
		h.state.playing.curPlaying = { localTrack: { filename: 'test.mp3' } };
		const updates = [];
		const controller = new AbortController();
		await h.api.alignLyrics({
			songId: '777', signal: controller.signal,
			lines: [{ time: 1000, duration: 2000, originalLyric: '你好世界' }],
			onUpdate: payload => updates.push(payload),
		});
		controller.abort();
		assert.ok(updates.some(p => p.source.predicted && p.yrc.lyric), type);
	}
	assert.equal(await neri.initLocalOnnxEngine(), true);
	assert.equal(attempts, 4);
	assert.equal(mainSessions, 0);
	assert.equal(neri.getLocalOnnxStatus().backend, 'worker');
	assert.equal(neri.getLocalOnnxStatus().workerError, '');
	assert.deepEqual(h.fetchCalls, []);
});

test('browser-loader initLocalOnnxEngine configures ORT WASM session and clearLocalOnnxCache resets', async () => {
	const createdProviders = [];
	let sessionRunCount = 0;
	const storage = Object.create({
		getItem(k) { return this[k] ?? null; },
		setItem(k, v) { this[k] = v; },
		removeItem(k) { delete this[k]; },
	});
	storage['hubertfa-lyrics-amll-enabled'] = 'false';
	storage['hubertfa-lyrics-cross-platform-enabled'] = 'false';
	storage['hubertfa-lyrics-local-onnx-enabled'] = 'false';
	const window = {
		setTimeout() {},
		clearTimeout() {},
		ort: {
			env: { wasm: { numThreads: 4, simd: false, wasmPaths: '' } },
			Tensor: class MockTensor {
				constructor(type, data, dims) {
					this.type = type;
					this.data = data;
					this.dims = dims;
				}
			},
			InferenceSession: {
				async create(_bytes, opts) {
					createdProviders.push(...(opts?.executionProviders || []));
					return {
						inputNames: ['mel'],
						outputNames: ['output'],
						async run(feeds) {
							sessionRunCount += 1;
							assert.equal(feeds.mel.dims[1], 80);
							assert.equal(feeds.mel.dims[2], 2000);
							const out = new Float32Array(1000 * 128);
							for (let t = 0; t < 1000; t += 1) {
								out[t * 128 + 0] = 4;
								out[t * 128 + 127] = -5;
							}
							for (let t = 5; t <= 10; t += 1) {
								out[t * 128 + 10] = 8;
								out[t * 128 + 127] = 5;
							}
							return { output: { data: out } };
						},
					};
				},
			},
		},
	};
	vm.runInNewContext(MAIN_BUNDLE, {
		...workerEnvironment(window),
		window,
		localStorage: storage,
		console,
		Blob,
		Event,
		AbortController,
		document: { dispatchEvent() {}, getElementById() { return null; } },
		fetch: async () => { throw new Error('unexpected fetch'); },
	});
	const { neri } = window.rnpLyricAlignerBridge;
	const pronBin = buildMinimalPronBin();
	const dummyModel = new Uint8Array(512 * 1024);
	dummyModel[0] = 0x08;
	await neri.importLocalOnnxAsset('model', dummyModel.buffer);
	await neri.importLocalOnnxAsset('pron', pronBin.buffer.slice(pronBin.byteOffset, pronBin.byteOffset + pronBin.byteLength));
	const ok = await neri.initLocalOnnxEngine();
	assert.equal(ok, true);
	assert.deepEqual(createdProviders, ['wasm']);
	assert.equal(sessionRunCount, 1, 'warmup must finish before readiness');
	assert.ok(neri.getLocalOnnxStatus().warmupMs >= 0);
	assert.equal(window.ort.env.wasm.numThreads, 1);
	assert.equal(window.ort.env.wasm.simd, true);
	assert.equal(neri.defaultNeriEngine.isReady(), true);
	assert.equal(neri.getLocalOnnxStatus().state, 'ready');
	assert.equal(neri.getLocalOnnxStatus().backend, 'worker');
	assert.equal(neri.getLocalOnnxStatus().workerError, '');
	await neri.refreshLocalOnnxCacheStatus();
	assert.equal(neri.getLocalOnnxStatus().backend, 'worker');

	const spans = await neri.defaultNeriEngine.alignLinePcm({
		pcm: new Float32Array(16000),
		sampleRate: 16000,
		channels: 1,
		lineStartMs: 0,
		lineLengthMs: 1000,
		text: '你',
		lang: 'zh',
	});
	assert.equal(sessionRunCount, 2, 'one warmup and one actual line');
	assert.ok(spans && spans.length === 1);
	assert.equal(spans[0].start_ms, 100);

	await neri.clearLocalOnnxCache();
	assert.equal(neri.defaultNeriEngine.isReady(), false);
	assert.equal(neri.getLocalOnnxStatus().state, 'idle');
	assert.equal(neri.getLocalOnnxStatus().backend, 'none');
	assert.equal(neri.getLocalOnnxStatus().workerError, '');
});

test('neri alignFullAudio stitches multiple 20s windows cleanly', async () => {
	const { api } = createHarness();
	let calls = 0;
	const engine = api.neri.createNeriEngine({
		pronBuffer: buildMinimalPronBin(),
		runMel: async () => {
			calls += 1;
			const out = new Float32Array(1000 * 128);
			for (let t = 0; t < 1000; t += 1) {
				out[t * 128 + 0] = 4;
				out[t * 128 + 127] = -5;
			}
			// Put phone 10 at window-local frames 200..210 (4.0s..4.2s)
			for (let t = 200; t <= 210; t += 1) {
				out[t * 128 + 10] = 8;
				out[t * 128 + 127] = 5;
			}
			return out;
		},
	});
	const pcm16k = new Float32Array(25 * 16000); // 25s -> 2 windows (0..20s, 16..36s)
	const map = await engine.alignFullAudio({
		pcm16k,
		lines: [
			{ time: 3000, duration: 3000, originalLyric: '你' },
			{ time: 19000, duration: 3000, originalLyric: '你' },
		],
		lang: 'zh',
	});
	assert.equal(calls, 2);
	assert.equal(map.get(0)?.[0]?.start_ms, 4000);
	assert.equal(map.get(1)?.[0]?.start_ms, 20000);
});

test('browser-loader tries China mirrors before direct GitHub and skips 502/HTML errors', async () => {
	const attemptedUrls = [];
	const pronBin = buildMinimalPronBin();
	const storage = Object.create({
		getItem(k) { return this[k] ?? null; },
		setItem(k, v) { this[k] = v; },
		removeItem(k) { delete this[k]; },
	});
	storage['hubertfa-lyrics-amll-enabled'] = 'false';
	storage['hubertfa-lyrics-cross-platform-enabled'] = 'false';
	storage['hubertfa-lyrics-local-onnx-enabled'] = 'false';
	const window = {
		setTimeout() {},
		clearTimeout() {},
		ort: {
			env: { wasm: { numThreads: 4, simd: false, wasmPaths: '' } },
			Tensor: class MockTensor {
				constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; }
			},
			InferenceSession: {
				async create() {
					return { inputNames: ['mel'], outputNames: ['output'], async run() { return { output: { data: new Float32Array(1000 * 128) } }; } };
				},
			},
		},
	};
	vm.runInNewContext(MAIN_BUNDLE, {
		...workerEnvironment(window),
		window,
		localStorage: storage,
		console,
		Blob,
		Event,
		AbortController,
		document: { dispatchEvent() {}, getElementById() { return null; } },
		fetch: async () => { throw new Error('unexpected global fetch'); },
	});
	const { neri } = window.rnpLyricAlignerBridge;
	const ghUrl = 'https://github.com/cwuom/NeriPlayer/releases/download/lyric-alignment-v3/nla-pron-v3.bin';
	const mirrors = neri.buildMirrorDownloadUrls(ghUrl);
	assert.ok(mirrors.length >= 4);
	assert.ok(mirrors[0].startsWith('https://gh-proxy.org/'));
	assert.equal(mirrors[mirrors.length - 1], ghUrl);

	const hfMirrors = neri.buildMirrorDownloadUrls('https://huggingface.co/foo/bar/resolve/main/model.onnx');
	assert.equal(hfMirrors[0], 'https://hf-mirror.com/foo/bar/resolve/main/model.onnx');
	assert.equal(hfMirrors[1], 'https://huggingface.co/foo/bar/resolve/main/model.onnx');

	const dummyModel = new Uint8Array(512 * 1024);
	dummyModel[0] = 0x08;
	await neri.importLocalOnnxAsset('model', dummyModel.buffer);
	const ok = await neri.initLocalOnnxEngine({
		fetchImpl: async (url) => {
			attemptedUrls.push(String(url));
			if (attemptedUrls.length === 1) {
				return { ok: false, status: 502, async arrayBuffer() { return new ArrayBuffer(0); } };
			}
			if (attemptedUrls.length === 2) {
				const html = Buffer.from('<!DOCTYPE html><html>error</html>', 'utf8');
				return { ok: true, status: 200, async arrayBuffer() { return html.buffer.slice(html.byteOffset, html.byteOffset + html.byteLength); } };
			}
			return {
				ok: true,
				status: 200,
				async arrayBuffer() {
					return pronBin.buffer.slice(pronBin.byteOffset, pronBin.byteOffset + pronBin.byteLength);
				},
			};
		},
	});
	assert.equal(ok, true);
	assert.equal(attemptedUrls.length, 3);
	assert.ok(attemptedUrls[0].startsWith('https://gh-proxy.org/'));
	assert.ok(attemptedUrls[1].startsWith('https://gh-proxy.com/'));
	assert.ok(attemptedUrls[2].startsWith('https://hk.gh-proxy.com/'));
	assert.equal(neri.getLocalOnnxStatus().state, 'ready');
});

test('browser-loader downloads int8 by default and switches to fp32 independently', async () => {
	const downloadedUrls = [];
	const pronBin = buildMinimalPronBin();
	const storage = Object.create({
		getItem(k) { return this[k] ?? null; },
		setItem(k, v) { this[k] = v; },
		removeItem(k) { delete this[k]; },
	});
	storage['hubertfa-lyrics-amll-enabled'] = 'false';
	storage['hubertfa-lyrics-cross-platform-enabled'] = 'false';
	storage['hubertfa-lyrics-local-onnx-enabled'] = 'false';
	const window = {
		setTimeout() {},
		clearTimeout() {},
		ort: {
			env: { wasm: { numThreads: 4, simd: false, wasmPaths: '' } },
			Tensor: class MockTensor {
				constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; }
			},
			InferenceSession: {
				async create() {
					return { inputNames: ['mel'], outputNames: ['output'], async run() { return { output: { data: new Float32Array(1000 * 128) } }; } };
				},
			},
		},
	};
	vm.runInNewContext(MAIN_BUNDLE, {
		...workerEnvironment(window),
		window,
		localStorage: storage,
		console,
		Blob,
		Event,
		AbortController,
		document: { dispatchEvent() {}, getElementById() { return null; } },
		fetch: async () => { throw new Error('unexpected global fetch'); },
	});
	const { neri } = window.rnpLyricAlignerBridge;
	const fetchImpl = async (url) => {
		const u = String(url);
		downloadedUrls.push(u);
		if (u.includes('nla-pron-v3.bin')) {
			return {
				ok: true,
				status: 200,
				async arrayBuffer() {
					return pronBin.buffer.slice(pronBin.byteOffset, pronBin.byteOffset + pronBin.byteLength);
				},
			};
		}
		return {
			ok: true,
			status: 200,
			async arrayBuffer() {
				return new Uint8Array([1, 2, 3, 4]).buffer;
			},
		};
	};

	const okInt8 = await neri.initLocalOnnxEngine({ fetchImpl });
	assert.equal(okInt8, true);
	assert.equal(neri.getLocalOnnxStatus().variant, 'int8');
	assert.equal(window.rnpLyricAlignerBridge.getConfig().localOnnxVariant, 'int8');
	assert.equal(downloadedUrls.length, 2);
	assert.equal(downloadedUrls[0], 'https://cdn.jsdmirror.com/gh/SUlTlUS/LyricAligner@f59edd8589c2c285208101f8d376ac7b3ec2b654/models/nla-t-v3-int8.onnx');
	assert.ok(downloadedUrls[1].startsWith('https://gh-proxy.org/') && downloadedUrls[1].endsWith('/nla-pron-v3.bin'));

	storage['hubertfa-lyrics-onnx-model-variant'] = 'fp32';
	const okFp32 = await neri.initLocalOnnxEngine({ fetchImpl });
	assert.equal(okFp32, true);
	assert.equal(neri.getLocalOnnxStatus().variant, 'fp32');
	assert.equal(window.rnpLyricAlignerBridge.getConfig().localOnnxVariant, 'fp32');
	assert.equal(downloadedUrls.length, 3, 'should only download fp32 model and reuse cached pron dict');
	assert.equal(downloadedUrls[2], 'https://cdn.jsdmirror.com/gh/SUlTlUS/LyricAligner@f59edd8589c2c285208101f8d376ac7b3ec2b654/models/nla-t-v3-fp32.onnx');
});

test('browser-loader enforces SHA-256 verification and skips download when allowDownload is false', async () => {
	const fetchedUrls = [];
	const pronBin = buildMinimalPronBin();
	const storage = Object.create({
		getItem(k) { return this[k] ?? null; },
		setItem(k, v) { this[k] = v; },
		removeItem(k) { delete this[k]; },
	});
	storage['hubertfa-lyrics-amll-enabled'] = 'false';
	storage['hubertfa-lyrics-cross-platform-enabled'] = 'false';
	storage['hubertfa-lyrics-local-onnx-enabled'] = 'false';
	const window = {
		setTimeout,
		clearTimeout,
		ort: {
			env: { wasm: {} },
			Tensor: class { constructor(t, d, dims) { this.type = t; this.data = d; this.dims = dims; } },
			InferenceSession: { async create() { return { inputNames: ['mel'], outputNames: ['output'], async run() { return { output: { data: new Float32Array(1000 * 128) } }; } }; } },
		},
	};
	vm.runInNewContext(MAIN_BUNDLE, {
		window,
		localStorage: storage,
		console,
		Blob,
		Event,
		AbortController,
		...workerEnvironment(window),
		document: { dispatchEvent() {}, getElementById() { return null; } },
		fetch: async () => { throw new Error('unexpected global fetch'); },
	});
	const { neri } = window.rnpLyricAlignerBridge;
	assert.equal(await neri.sha256Hex(Buffer.from('abc', 'utf8')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');

	const fetchImpl = async (url) => {
		fetchedUrls.push(String(url));
		if (String(url).includes('nla-pron-v3.bin')) {
			return { ok: true, status: 200, async arrayBuffer() { return pronBin.buffer.slice(pronBin.byteOffset, pronBin.byteOffset + pronBin.byteLength); } };
		}
		return { ok: true, status: 200, async arrayBuffer() { return new Uint8Array([1, 2, 3, 4]).buffer; } };
	};

	// allowDownload: false must make zero network calls when cache is empty
	const okNoDl = await neri.initLocalOnnxEngine({ allowDownload: false, fetchImpl });
	assert.equal(okNoDl, false);
	assert.equal(neri.getLocalOnnxStatus().state, 'idle', 'allowDownload: false must return to idle, not stay loading');
	assert.equal(fetchedUrls.length, 0);

	// verifySha256: true must reject bytes whose SHA-256 does not match the pinned manifest
	const okBadHash = await neri.initLocalOnnxEngine({ verifySha256: true, fetchImpl });
	assert.equal(okBadHash, false);
	assert.ok(fetchedUrls.length > 0);
	assert.ok(neri.getLocalOnnxStatus().message.includes('SHA-256'));
});

test('parsePronBin rejects truncated buffers and oversized counts safely', () => {
	const { parsePronBin } = require('../src/neri/pron');
	const buf = Buffer.alloc(16);
	buf.write('NPR1', 0, 'ascii');
	buf.writeUInt32LE(0x7fffffff, 4); // absurd syllable count
	assert.throws(() => parsePronBin(buf), /invalid syllable count/i);

	const truncated = Buffer.alloc(12);
	truncated.write('NPR1', 0, 'ascii');
	truncated.writeUInt32LE(1, 4);
	truncated.writeUInt32LE(9999, 8); // blob length exceeds buffer
	assert.throws(() => parsePronBin(truncated), /truncated/i);
});

test('getNcmCacheDirs reads setting.storageCachePath from Redux store', async () => {
	const storage = Object.create({
		getItem(k) { return this[k] ?? null; },
		setItem(k, v) { this[k] = v; },
		removeItem(k) { delete this[k]; },
	});
	storage['hubertfa-lyrics-amll-enabled'] = 'false';
	storage['hubertfa-lyrics-cross-platform-enabled'] = 'false';
	storage['hubertfa-lyrics-local-onnx-enabled'] = 'true';
	storage['hubertfa-lyrics-cache-align-enabled'] = 'true';

	const customCache = 'D:\\MyNcmCache';
	const readDirs = [];
	const plain = new Uint8Array(64);
	const encrypted = new Uint8Array(plain.length);
	for (let i = 0; i < plain.length; i += 1) encrypted[i] = plain[i] ^ 0xa3;

	const state = {
		playing: { trackFileType: 'online', resourceTrackId: 65432 },
		setting: { storageCachePath: customCache },
	};
	const store = { getState: () => state, subscribe() {} };
	const window = { setTimeout() {}, clearTimeout() {} };
	vm.runInNewContext(MAIN_BUNDLE, {
		window,
		localStorage: storage,
		console,
		Blob,
		Event,
		AbortController,
		performance: { now: () => 0 },
		document: {
			dispatchEvent() {},
			getElementById: () => ({
				_reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } },
			}),
		},
		betterncm: {
			fs: {
				readDir: async (dir) => {
					readDirs.push(dir);
					if (dir === `${customCache}\\Cache`) return ['65432-999-hash.uc', '65432-999-hash.idx'];
					return [];
				},
				readFileText: async () => JSON.stringify({ size: '64', t: true, zone: ['0 63'] }),
				readFileBinary: async () => encrypted.buffer,
			},
		},
		AudioContext: class {
			async decodeAudioData() {
				return { sampleRate: 16000, numberOfChannels: 1, length: 16000, getChannelData: () => new Float32Array(16000) };
			}
			async close() {}
		},
		fetch: async () => { throw new Error('unexpected fetch'); },
	});

	const api = window.rnpLyricAlignerBridge;
	let fullCalls = 0;
	api.neri.defaultNeriEngine.isReady = () => true;
	api.neri.defaultNeriEngine.alignFullAudio = async () => {
		fullCalls += 1;
		return new Map([[0, [{ start_char: 0, end_char: 2, start_ms: 1000, end_ms: 2500 }]]]);
	};

	const res = await api.alignLyrics({
		songId: '65432',
		lines: [{ time: 1000, duration: 2000, originalLyric: '路径' }],
	});
	assert.deepEqual(readDirs, [customCache, `${customCache}\\Cache`]);
	assert.equal(fullCalls, 1);
	assert.ok(res?.yrc?.lyric?.includes('(1000,1500,0)路径'));
});

test('getNcmCacheDirs reads Storage._cacheDir from window.webpackJsonp when setting.storageCachePath is empty', async () => {
	const storage = Object.create({
		getItem(k) { return this[k] ?? null; },
		setItem(k, v) { this[k] = v; },
		removeItem(k) { delete this[k]; },
	});
	storage['hubertfa-lyrics-amll-enabled'] = 'false';
	storage['hubertfa-lyrics-cross-platform-enabled'] = 'false';
	storage['hubertfa-lyrics-local-onnx-enabled'] = 'true';
	storage['hubertfa-lyrics-cache-align-enabled'] = 'true';

	const ncmCache = 'C:\\Users\\alice\\AppData\\Local\\NetEase\\CloudMusic\\Cache';
	const readDirs = [];
	const plain = new Uint8Array(64);
	const encrypted = new Uint8Array(plain.length);
	for (let i = 0; i < plain.length; i += 1) encrypted[i] = plain[i] ^ 0xa3;

	const state = {
		playing: { trackFileType: 'online', resourceTrackId: 76543 },
		setting: { storageCachePath: '' },
	};
	const store = { getState: () => state, subscribe() {} };
	const fakeReq = {
		c: {
			4: { exports: { Storage: { _cacheDir: ncmCache, _downloadDir: 'C:\\Users\\alice\\Music' } } },
		},
	};
	const window = {
		setTimeout() {},
		clearTimeout() {},
		webpackJsonp: {
			push(chunk) {
				const mods = chunk[1];
				const entry = chunk[2][0][0];
				mods[entry]({}, {}, fakeReq);
			},
		},
	};
	// Make webpackJsonp pass Array.isArray check
	window.webpackJsonp = [];
	window.webpackJsonp.push = (chunk) => {
		const mods = chunk[1];
		const entry = chunk[2][0][0];
		mods[entry]({}, {}, fakeReq);
		return 1;
	};
	vm.runInNewContext(MAIN_BUNDLE, {
		window,
		localStorage: storage,
		console,
		Blob,
		Event,
		AbortController,
		performance: { now: () => 0 },
		document: {
			dispatchEvent() {},
			getElementById: () => ({
				_reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } },
			}),
		},
		betterncm: {
			fs: {
				readDir: async (dir) => {
					readDirs.push(dir);
					if (dir === `${ncmCache}\\Cache`) return ['76543-999-hash.uc', '76543-999-hash.idx'];
					return [];
				},
				readFileText: async () => JSON.stringify({ size: '64', t: true, zone: ['0 63'] }),
				readFileBinary: async () => encrypted.buffer,
			},
		},
		AudioContext: class {
			async decodeAudioData() {
				return { sampleRate: 16000, numberOfChannels: 1, length: 16000, getChannelData: () => new Float32Array(16000) };
			}
			async close() {}
		},
		fetch: async () => { throw new Error('unexpected fetch'); },
	});

	const api = window.rnpLyricAlignerBridge;
	let fullCalls = 0;
	api.neri.defaultNeriEngine.isReady = () => true;
	api.neri.defaultNeriEngine.alignFullAudio = async () => {
		fullCalls += 1;
		return new Map([[0, [{ start_char: 0, end_char: 2, start_ms: 1000, end_ms: 2500 }]]]);
	};

	const res = await api.alignLyrics({
		songId: '76543',
		lines: [{ time: 1000, duration: 2000, originalLyric: '缓存' }],
	});
	assert.deepEqual(readDirs, [ncmCache, `${ncmCache}\\Cache`]);
	assert.equal(fullCalls, 1);
	assert.ok(res?.yrc?.lyric?.includes('(1000,1500,0)缓存'));
});

test('browser-loader rejects JSON error bodies and auto-clears corrupted cached model', async () => {
	const attempted = [];
	const pronBin = buildMinimalPronBin();
	let createAttempt = 0;
	const storage = Object.create({
		getItem(k) { return this[k] ?? null; },
		setItem(k, v) { this[k] = v; },
		removeItem(k) { delete this[k]; },
	});
	storage['hubertfa-lyrics-amll-enabled'] = 'false';
	storage['hubertfa-lyrics-cross-platform-enabled'] = 'false';
	storage['hubertfa-lyrics-local-onnx-enabled'] = 'false';
	const window = {
		setTimeout() {},
		clearTimeout() {},
		ort: {
			env: { wasm: { numThreads: 1, simd: true, wasmPaths: '' } },
			Tensor: class MockTensor {
				constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; }
			},
			InferenceSession: {
				async create() {
					createAttempt += 1;
					if (createAttempt <= 2) {
						throw new Error('Protobuf parsing failed');
					}
					return { inputNames: ['mel'], outputNames: ['output'], async run() { return { output: { data: new Float32Array(1000 * 128) } }; } };
				},
			},
		},
	};
	vm.runInNewContext(MAIN_BUNDLE, {
		...workerEnvironment(window),
		window,
		localStorage: storage,
		console,
		Blob,
		Event,
		AbortController,
		document: { dispatchEvent() {}, getElementById() { return null; } },
		fetch: async () => { throw new Error('unexpected global fetch'); },
	});
	const { neri } = window.rnpLyricAlignerBridge;
	await neri.importLocalOnnxAsset('pron', pronBin.buffer.slice(pronBin.byteOffset, pronBin.byteOffset + pronBin.byteLength));

	// First download returns JSON error on first mirror, valid bytes on second mirror, then create() fails -> auto-clears cache
	const ok1 = await neri.initLocalOnnxEngine({
		fetchImpl: async (url) => {
			attempted.push(String(url));
			if (attempted.length === 1) {
				const jsonErr = Buffer.from('{"error":"rate limit"}', 'utf8');
				return { ok: true, status: 200, async arrayBuffer() { return jsonErr.buffer.slice(jsonErr.byteOffset, jsonErr.byteOffset + jsonErr.byteLength); } };
			}
			return { ok: true, status: 200, async arrayBuffer() { return new Uint8Array([0x08, 0x09, 0x12, 0x00, 0x01]).buffer; } };
		},
	});
	assert.equal(ok1, false);
	assert.equal(attempted.length, 2, 'JSON error response must be rejected and fall through to next mirror');
	assert.equal(neri.getLocalOnnxStatus().hasModel, false, 'corrupted model cache must be auto-cleared');
	assert.ok(neri.getLocalOnnxStatus().message.includes('自动清理缓存'));

	// Re-downloading clean model succeeds
	const ok2 = await neri.initLocalOnnxEngine({
		fetchImpl: async () => ({
			ok: true,
			status: 200,
			async arrayBuffer() { return new Uint8Array([0x08, 0x09, 0x12, 0x00, 0x01]).buffer; },
		}),
	});
	assert.equal(ok2, true);
	assert.equal(neri.getLocalOnnxStatus().state, 'ready');
});

test('first playing song dynamically switches to on-device alignment once model becomes ready mid-song', async () => {
	const h = createHarness({
		'hubertfa-lyrics-local-onnx-enabled': 'true',
	});
	let ready = false;
	let alignCalls = 0;
	h.api.neri.defaultNeriEngine.isReady = () => ready;
	h.api.neri.defaultNeriEngine.alignLinePcm = async ({ lineStartMs }) => {
		alignCalls += 1;
		return [
			{ start_char: 0, end_char: 1, start_ms: lineStartMs, end_ms: lineStartMs + 300 },
			{ start_char: 1, end_char: 2, start_ms: lineStartMs + 300, end_ms: lineStartMs + 1000 },
		];
	};

	const updates = [];
	const abort = new AbortController();
	await h.api.alignLyrics({
		songId: '777',
		lines: [
			{ time: 1000, duration: 1000, originalLyric: '你好' },
			{ time: 5000, duration: 1000, originalLyric: '世界' },
		],
		signal: abort.signal,
		onUpdate: (u) => updates.push(u),
	});

	// Model finishes loading AFTER alignLyrics has already started
	ready = true;
	h.callbacks.get('audioplayer.onPlayProgress')(777, 1.0);
	h.callbacks.get('audioplayer.onAudioData')({ pts: 1000, data: new Int16Array(48 * 1000 * 2).buffer });
	for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
	// Advance playback past the line window so anti-jump flushes the real alignment
	h.callbacks.get('audioplayer.onPlayProgress')(777, 2.5);
	abort.abort();

	assert.equal(alignCalls, 1, 'first song must use alignLinePcm as soon as model becomes ready');
	const realUpdate = updates.find((u) => !u.source?.predicted);
	assert.ok(realUpdate, 'expected real alignment update after late model readiness');
	assert.ok(realUpdate.yrc.lyric.includes('(1000,300,0)你(1300,700,0)好'));
});

test('decodeUcBuffer and readOnlineCachedAudioBytes read and XOR-decrypt NCM .uc cache', async () => {
	const { decodeUcBuffer, findNcmCacheAudioFile, readOnlineCachedAudioBytes } = require('../src/aligner');
	const plain = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00]); // "ID3\x03\x00"
	const encrypted = new Uint8Array(plain.length);
	for (let i = 0; i < plain.length; i += 1) encrypted[i] = plain[i] ^ 0xa3;

	const decrypted = new Uint8Array(decodeUcBuffer(encrypted));
	assert.deepEqual(Array.from(decrypted), Array.from(plain));

	const prevLocalStorage = global.localStorage;
	global.localStorage = {
		getItem: (k) => (k === 'hfa_ncm_cache_dir' ? 'C:\\NcmCache' : null),
	};
	try {
		const fakeFs = {
			readDir: async () => ['99999-320-abc.uc!', '99999-320-abc.uc', '11111-128-xyz.uc'],
			readFileBinary: async (p) => {
				assert.equal(p, 'C:\\NcmCache\\99999-320-abc.uc');
				return encrypted.buffer;
			},
		};
		const found = await findNcmCacheAudioFile(99999, { fs: fakeFs });
		assert.deepEqual(found, { path: 'C:\\NcmCache\\99999-320-abc.uc', isUc: true, complete: true });

		const bytes = await readOnlineCachedAudioBytes(99999, { fs: fakeFs });
		assert.deepEqual(Array.from(new Uint8Array(bytes)), Array.from(plain));
	} finally {
		global.localStorage = prevLocalStorage;
	}
});

test('cacheAlignEnabled toggles online .uc cache full-audio alignment', async () => {
	const loadWithCacheFs = (initialStorage = {}) => {
		const storage = Object.create({
			getItem(k) { return this[k] ?? null; },
			setItem(k, v) { this[k] = v; },
			removeItem(k) { delete this[k]; },
		});
		storage['hubertfa-lyrics-amll-enabled'] = 'false';
		storage['hubertfa-lyrics-cross-platform-enabled'] = 'false';
		storage['hubertfa-lyrics-local-onnx-enabled'] = 'true';
		storage['hfa_ncm_cache_dir'] = 'C:\\NcmCache';
		Object.assign(storage, initialStorage);

		const callbacks = new Map();
		const state = { playing: { trackFileType: 'online', resourceTrackId: 888 } };
		const store = { getState: () => state, subscribe() {} };
		const channel = {
			call() {},
			registerCall: {
				__rnpMultiplexer: {
					addListener(name, cb) { callbacks.set(name, cb); },
					removeListener(name) { callbacks.delete(name); },
				},
			},
		};
		let readDirCalls = 0;
		let readBinaryCalls = 0;
		const plain = new Uint8Array(64);
		const encrypted = new Uint8Array(plain.length);
		for (let i = 0; i < plain.length; i += 1) encrypted[i] = plain[i] ^ 0xa3;

		const window = { setTimeout() {}, clearTimeout() {} };
		vm.runInNewContext(MAIN_BUNDLE, {
			window,
			channel,
			localStorage: storage,
			console,
			Blob,
			Event,
			AbortController,
			performance: { now: () => 0 },
			document: {
				dispatchEvent() {},
				getElementById: () => ({
					_reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } },
				}),
			},
			betterncm: {
				fs: {
					readFileText: () => 'test-key',
					readDir: async () => {
						readDirCalls += 1;
						return ['888-320-abc.uc'];
					},
					readFileBinary: async () => {
						readBinaryCalls += 1;
						return encrypted.buffer;
					},
				},
			},
			AudioContext: class {
				async decodeAudioData() {
					return { sampleRate: 16000, numberOfChannels: 1, length: 16000, getChannelData: () => new Float32Array(16000) };
				}
				async close() {}
			},
			fetch: async () => { throw new Error('unexpected fetch'); },
		});
		return {
			api: window.rnpLyricAlignerBridge,
			callbacks,
			getCounts: () => ({ readDirCalls, readBinaryCalls }),
		};
	};

	const lines = [
		{ time: 1000, duration: 2000, originalLyric: '测试' },
		{ time: 4000, duration: 2000, originalLyric: '歌词' },
	];

	// Default is true
	const hDefault = loadWithCacheFs();
	assert.equal(hDefault.api.getConfig().cacheAlignEnabled, true);

	// Disabled: must skip readDir and alignFullAudio, fall back to stream watcher
	const hOff = loadWithCacheFs({ 'hubertfa-lyrics-cache-align-enabled': 'false' });
	assert.equal(hOff.api.getConfig().cacheAlignEnabled, false);
	let fullCallsOff = 0;
	hOff.api.neri.defaultNeriEngine.isReady = () => true;
	hOff.api.neri.defaultNeriEngine.alignFullAudio = async () => {
		fullCallsOff += 1;
		return new Map();
	};
	const abortOff = new AbortController();
	await hOff.api.alignLyrics({ songId: '888', lines, signal: abortOff.signal });
	assert.equal(hOff.getCounts().readDirCalls, 0);
	assert.equal(fullCallsOff, 0);
	assert.ok(hOff.callbacks.size > 0, 'should attach stream watcher when cache align is disabled');
	abortOff.abort();

	// Enabled: must read .uc cache and invoke alignFullAudio
	const hOn = loadWithCacheFs({ 'hubertfa-lyrics-cache-align-enabled': 'true' });
	assert.equal(hOn.api.getConfig().cacheAlignEnabled, true);
	let fullCallsOn = 0;
	hOn.api.neri.defaultNeriEngine.isReady = () => true;
	const stages = [];
	hOn.api.neri.subscribeLocalOnnxStatus(({ analysis }) => {
		if (analysis) stages.push(analysis.stage);
	});
	hOn.api.neri.defaultNeriEngine.alignFullAudio = async ({ onProgress }) => {
		fullCallsOn += 1;
		onProgress({ stage: 'inference', completed: 1, total: 2 });
		return new Map([[0, [{ start_char: 0, end_char: 2, start_ms: 1000, end_ms: 2500 }]]]);
	};
	const resOn = await hOn.api.alignLyrics({ songId: '888', lines });
	assert.equal(hOn.getCounts().readDirCalls, 1);
	assert.equal(hOn.getCounts().readBinaryCalls, 1);
	assert.equal(fullCallsOn, 1);
	assert.deepEqual(stages, ['decode', 'inference', 'done']);
	assert.equal(hOn.api.neri.getLocalOnnxStatus().analysis.completed, 1);
	assert.equal(hOn.api.neri.getLocalOnnxStatus().analysis.total, 2);
	assert.ok(resOn?.yrc?.lyric?.includes('(1000,1500,0)测试'));

	const cancelled = loadWithCacheFs();
	const controller = new AbortController();
	cancelled.api.neri.defaultNeriEngine.isReady = () => true;
	cancelled.api.neri.defaultNeriEngine.alignFullAudio = async ({ onProgress }) => {
		controller.abort();
		onProgress({ stage: 'inference', completed: 2, total: 2 });
		return new Map();
	};
	await cancelled.api.alignLyrics({ songId: '888', lines, signal: controller.signal });
	assert.equal(cancelled.api.neri.getLocalOnnxStatus().analysis, null);
});

test('pre-cache poller waits for .idx completion and reads Blob via betterncm.fs.readFile', async () => {
	const { readOnlineCachedAudioBytes } = require('../src/aligner');
	const plain = new Uint8Array(64);
	for (let i = 0; i < plain.length; i += 1) plain[i] = i & 0xff;
	const encrypted = new Uint8Array(plain.length);
	for (let i = 0; i < plain.length; i += 1) encrypted[i] = plain[i] ^ 0xa3;

	let idxJson = JSON.stringify({ size: '64', t: false, zone: ['0 31'] });
	const fakeFs = {
		readDir: async () => ['91234-999-hash.uc', '91234-999-hash.idx'],
		readFileText: async () => idxJson,
		// No readFileBinary: must fall back to readFile returning a Blob
		readFile: async () => new Blob([encrypted]),
	};

	const prevLocalStorage = global.localStorage;
	global.localStorage = { getItem: (k) => (k === 'hfa_ncm_cache_dir' ? 'C:\\NcmCache' : null) };
	try {
		const incomplete = await readOnlineCachedAudioBytes(91234, { fs: fakeFs, requireComplete: true });
		assert.equal(incomplete, null, 'incomplete .idx must be skipped when requireComplete is true');
	} finally {
		global.localStorage = prevLocalStorage;
	}

	// Now test the background pre-cache poller inside bundled alignLyrics
	const storage = Object.create({
		getItem(k) { return this[k] ?? null; },
		setItem(k, v) { this[k] = v; },
		removeItem(k) { delete this[k]; },
	});
	storage['hubertfa-lyrics-amll-enabled'] = 'false';
	storage['hubertfa-lyrics-cross-platform-enabled'] = 'false';
	storage['hubertfa-lyrics-local-onnx-enabled'] = 'true';
	storage['hubertfa-lyrics-cache-align-enabled'] = 'true';
	storage['hfa_ncm_cache_dir'] = 'C:\\NcmCache';

	const callbacks = new Map();
	const scheduled = [];
	const state = { playing: { trackFileType: 'online', resourceTrackId: 91234 } };
	const store = { getState: () => state, subscribe() {} };
	const channel = {
		call() {},
		registerCall: {
			__rnpMultiplexer: {
				addListener(name, cb) { callbacks.set(name, cb); },
				removeListener(name) { callbacks.delete(name); },
			},
		},
	};
	let timerId = 1;
	const window = {
		setTimeout(fn) {
			const id = timerId++;
			scheduled.push({ id, fn, cleared: false });
			return id;
		},
		clearTimeout(id) {
			const entry = scheduled.find((t) => t.id === id);
			if (entry) entry.cleared = true;
		},
	};
	vm.runInNewContext(MAIN_BUNDLE, {
		window,
		channel,
		localStorage: storage,
		console,
		Blob,
		Event,
		AbortController,
		performance: { now: () => 0 },
		document: {
			dispatchEvent() {},
			getElementById: () => ({
				_reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } },
			}),
		},
		betterncm: { fs: fakeFs },
		AudioContext: class {
			async decodeAudioData() {
				return { sampleRate: 16000, numberOfChannels: 1, length: 16000, getChannelData: () => new Float32Array(16000) };
			}
			async close() {}
		},
		fetch: async () => { throw new Error('unexpected fetch'); },
	});

	const api = window.rnpLyricAlignerBridge;
	let fullCalls = 0;
	api.neri.defaultNeriEngine.isReady = () => true;
	api.neri.defaultNeriEngine.alignFullAudio = async () => {
		fullCalls += 1;
		return new Map([
			[0, [{ start_char: 0, end_char: 2, start_ms: 1000, end_ms: 2500 }]],
			[1, [{ start_char: 0, end_char: 2, start_ms: 4000, end_ms: 5500 }]],
		]);
	};

	const updates = [];
	const abort = new AbortController();
	const timersBeforeAlign = scheduled.length;
	const res = await api.alignLyrics({
		songId: '91234',
		lines: [
			{ time: 1000, duration: 2000, originalLyric: '预缓' },
			{ time: 4000, duration: 2000, originalLyric: '对齐' },
		],
		signal: abort.signal,
		onUpdate: (u) => updates.push(u),
	});

	// Initially incomplete -> returns null, attaches stream watcher, and schedules poller
	assert.equal(res, null);
	assert.equal(fullCalls, 0);
	assert.ok(callbacks.size > 0, 'stream watcher should attach while pre-cache is incomplete');
	const pollTimers = scheduled.slice(timersBeforeAlign).filter((t) => !t.cleared);
	assert.ok(pollTimers.length >= 1, 'background poller timer should be scheduled');

	// Simulate NCM finishing the pre-cache download (.idx t:true)
	idxJson = JSON.stringify({ size: '64', t: true, zone: ['0 63'] });
	await pollTimers[pollTimers.length - 1].fn();

	assert.equal(fullCalls, 1, 'poller must invoke alignFullAudio once .idx is complete');
	assert.equal(callbacks.size, 0, 'stream watcher must stop after pre-cache full-audio alignment succeeds');
	const alignedUpdate = updates.find((u) => !u.source?.predicted && u.yrc?.lyric?.includes('(1000,1500,0)预缓'));
	assert.ok(alignedUpdate, 'poller must emit aligned YRC update');
	abort.abort();
});

for (const hosted of [false, true]) {
test(`bundled ${hosted ? 'BetterNCM' : 'direct'} worker routes results and cancels stale songs`, async (t) => {
	const { Worker } = require('node:worker_threads');
	const { bundleMain } = require('../scripts/bundle.cjs');
	const workerBundle = bundleMain(undefined, 'neri/worker.js');
	const runtime = `var ort = {
		env: { wasm: {} }, Tensor: class {},
		InferenceSession: { async create() { return { async run() {
			const data = new Float32Array(1000 * 128);
			for (let i = 0; i < 1000; i++) {
				data[i * 128] = 4;
				const voiced = i >= 200 && i <= 210;
				data[i * 128 + 10] = voiced ? 8 : 0;
				data[i * 128 + 127] = voiced ? 5 : -5;
			}
			return { output: { data } };
		} }; } }
	};`;
	const context = {
		setTimeout, clearTimeout,
		URL: { createObjectURL: blob => blob.code, revokeObjectURL() {} },
		Blob: class { constructor(parts) { this.code = parts.join(''); } },
		Worker: class {
			constructor(codeOrPath) {
				const code = codeOrPath === './worker.js' ? workerBundle : codeOrPath;
				this.thread = new Worker(`
					const { parentPort } = require('node:worker_threads');
					global.self = global;
					self.postMessage = (data, transfer) => parentPort.postMessage(data, transfer);
					parentPort.on('message', data => self.onmessage({ data }));
					self.importScripts = () => { require('node:vm').runInThisContext(${JSON.stringify(runtime)}); };
					require('node:vm').runInThisContext(${JSON.stringify(runtime + '\n' + code)});
				`, { eval: true });
				this.thread.on('error', err => this.onerror(err));
				this.thread.on('message', data => this.onmessage({ data }));
			}
			postMessage(data, transfer) { this.thread.postMessage(data, transfer); }
			terminate() { this.thread.terminate(); }
		},
	};
	if (hosted) {
		const html = require('node:fs').readFileSync(require.resolve('../src/worker-host.html'), 'utf8');
		const parent = {};
		let connect, thread, spawnedUrl;
		const frameState = { src: '' };
		const host = {
			...context, parent,
			location: { get hash() { return frameState.src ? new URL(frameState.src).hash : ''; } },
			window: { addEventListener(type, fn) { connect = fn; }, removeEventListener() {} },
			Worker: class extends context.Worker {
				constructor(workerUrl) {
					spawnedUrl = workerUrl;
					super(workerUrl);
					thread = this;
				}
			},
		};
		const evalHost = () => vm.runInNewContext(html.split('<script>')[1].split('</script>')[0], host);
		Object.assign(context, {
			location: { protocol: 'orpheus:' },
			URL, MessageChannel,
			Worker: class { constructor() { throw new Error('CSP forbids direct worker'); } },
			betterncm: { fs: { mountDir: async () => 'http://localhost:3670/mounted_dir/unit/' } },
			document: {
				addEventListener() {}, removeEventListener() {},
				body: { appendChild(frame) { evalHost(); frame.onload(); } },
				createElement() {
					return {
						get src() { return frameState.src; },
						set src(v) { frameState.src = v; },
						remove() { thread?.terminate(); },
						contentWindow: { postMessage(data, target, ports) {
							assert.equal(target, 'http://localhost:3670');
							assert.equal(typeof data.nonce, 'string');
							assert.equal(data.script, undefined, 'hosted worker must not pass Blob script');
							// Wrong nonce must be ignored
							connect({ data: { nonce: 'wrong' }, source: parent, origin: 'orpheus://orpheus', ports });
							assert.equal(spawnedUrl, undefined, 'wrong nonce must not spawn worker');
							connect({ data, source: parent, origin: 'orpheus://orpheus', ports });
							assert.equal(spawnedUrl, './worker.js', 'must only spawn fixed local ./worker.js');
						} },
					};
				},
			},
		});
	}
	vm.runInNewContext(MAIN_BUNDLE.replace('__require("./main.js");',
		'globalThis.client = __require("./neri/worker-client.js");'), context);
	const warmup = [];
	const worker = await context.client.startWorker({}, new Uint8Array(), buildMinimalPronBin(),
		null, event => warmup.push(event.stage));
	assert.deepEqual(warmup, ['warmup']);
	assert.ok(Number.isFinite(worker.warmupMs));
	t.after(() => worker.dispose());
	assert.equal(worker.host, hosted ? 'localhost' : 'direct');
	const { createNeriEngine } = require('../src/neri/engine');
	const engine = createNeriEngine();
	engine.configure({ worker });
	const encoded = new Uint8Array([1, 2, 3].map(n => n ^ 0xa3));
	const decoded = engine.decodeCache(encoded);
	assert.equal(encoded.byteLength, 0, 'the owned cache buffer must detach immediately');
	assert.deepEqual([...new Uint8Array(await decoded)], [1, 2, 3]);
	const planes = [new Float32Array(32000), new Float32Array(32000)];
	const full = engine.alignFullAudio({ planes, sampleRate: 16000,
		lines: [{ time: 0, duration: 1000, originalLyric: '你' }] });
	assert.deepEqual(planes.map(p => p.byteLength), [0, 0]);
	assert.equal((await full).size, 1);
	const args = {
		pcm16k: new Float32Array(25 * 16000),
		lines: [3000, 19000].map(time => ({ time, duration: 3000, originalLyric: '你' })),
	};
	const controller = new AbortController();
	const stale = worker.call('alignFullAudio', { ...args, signal: controller.signal });
	controller.abort();
	assert.equal((await stale).size, 0);
	let ticked = false;
	setTimeout(() => { ticked = true; }, 0);
	const progress = [];
	const result = await worker.call('alignFullAudio', { ...args, onProgress: event => {
		progress.push(event.stage === 'inference' ? [event.completed, event.total] : event.stage);
	} });
	assert.deepEqual(progress, ['prepare', [0, 2], [1, 2], [2, 2], 'align']);
	assert.ok(ticked);
	assert.equal(result.get(1)[0].start_ms, 20000);
});
}

test('channel mix preserves levels, resamples, and isolates partial byte views', () => {
	const { mixChannels, audioBuffer } = require('../src/neri/audio');
	const left = Float32Array.of(1, 0, 0.5, -1);
	const right = Float32Array.of(-1, 1, 1, -1);
	assert.deepEqual([...mixChannels([left, right], 32000)], [0, 0.75]);
	const bytes = Uint8Array.of(9, 4, 5, 8);
	assert.equal(audioBuffer(bytes, true), bytes.buffer);
	assert.deepEqual([...new Uint8Array(audioBuffer(bytes.subarray(1, 3), true))], [4, 5]);
	assert.notEqual(audioBuffer(bytes), bytes.buffer);
});

test('cache index shares scans, refreshes completion and forgets stale paths', async () => {
	const { findNcmCacheAudioFile, readOnlineCachedAudioBytes } = require('../src/aligner');
	const saved = global.localStorage;
	global.localStorage = { getItem: () => 'C:\\UnitCache' };
	let scans = 0, complete = false, removed = false;
	const fs = {
		readDir: async dir => {
			if (dir !== 'C:\\UnitCache') return [];
			scans++;
			return [removed ? '11-new.uc' : '11-old.uc', '11-old.idx', '112-b.mp3'];
		},
		readFileText: async () => JSON.stringify({ t: complete }),
		readFileBinary: async () => new ArrayBuffer(0),
	};
	try {
		const [a, b] = await Promise.all([11, 112].map(id => findNcmCacheAudioFile(id, { fs })));
		assert.equal(a.complete, false);
		assert.equal(b.path, 'C:\\UnitCache\\112-b.mp3');
		complete = true;
		assert.equal((await findNcmCacheAudioFile(11, { fs })).complete, true);
		assert.equal(scans, 1);
		removed = true;
		assert.equal(await readOnlineCachedAudioBytes(11, { fs }), null);
		assert.equal((await findNcmCacheAudioFile(11, { fs })).path, 'C:\\UnitCache\\11-new.uc');
		assert.equal(scans, 2);
	} finally {
		global.localStorage = saved;
	}
});
