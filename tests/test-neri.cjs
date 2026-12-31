'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const { bundleMain } = require('../scripts/bundle.cjs');

const MAIN_BUNDLE = bundleMain();

function createHarness(initialStorage = {}) {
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
	return { api: window.rnpLyricAlignerBridge, storage, callbacks, fetchCalls };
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
	assert.equal(window.ort.env.wasm.numThreads, 1);
	assert.equal(window.ort.env.wasm.simd, true);
	assert.equal(neri.defaultNeriEngine.isReady(), true);
	assert.equal(neri.getLocalOnnxStatus().state, 'ready');

	const spans = await neri.defaultNeriEngine.alignLinePcm({
		pcm: new Float32Array(16000),
		sampleRate: 16000,
		channels: 1,
		lineStartMs: 0,
		lineLengthMs: 1000,
		text: '你',
		lang: 'zh',
	});
	assert.equal(sessionRunCount, 1);
	assert.ok(spans && spans.length === 1);
	assert.equal(spans[0].start_ms, 100);

	await neri.clearLocalOnnxCache();
	assert.equal(neri.defaultNeriEngine.isReady(), false);
	assert.equal(neri.getLocalOnnxStatus().state, 'idle');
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
		window,
		localStorage: storage,
		console,
		Blob,
		Event,
		AbortController,
		URL,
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
		window,
		localStorage: storage,
		console,
		Blob,
		Event,
		AbortController,
		URL,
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
	assert.equal(downloadedUrls[0], 'https://cdn.jsdmirror.com/gh/SUlTlUS/LyricAligner@main/models/nla-t-v3-int8.onnx');
	assert.ok(downloadedUrls[1].startsWith('https://gh-proxy.org/') && downloadedUrls[1].endsWith('/nla-pron-v3.bin'));

	storage['hubertfa-lyrics-onnx-model-variant'] = 'fp32';
	const okFp32 = await neri.initLocalOnnxEngine({ fetchImpl });
	assert.equal(okFp32, true);
	assert.equal(neri.getLocalOnnxStatus().variant, 'fp32');
	assert.equal(window.rnpLyricAlignerBridge.getConfig().localOnnxVariant, 'fp32');
	assert.equal(downloadedUrls.length, 3, 'should only download fp32 model and reuse cached pron dict');
	assert.equal(downloadedUrls[2], 'https://cdn.jsdmirror.com/gh/SUlTlUS/LyricAligner@main/models/nla-t-v3-fp32.onnx');
});

test('browser-loader caches ort.min.js and ort-wasm-simd.wasm for offline reload', async () => {
	const fetchedUrls = [];
	const pronBin = buildMinimalPronBin();
	const fakeOrtJs = Buffer.from(
		'var ort = { env: { wasm: {} }, Tensor: class { constructor(t, d, dims) { this.type = t; this.data = d; this.dims = dims; } }, InferenceSession: { async create() { return { inputNames: ["mel"], outputNames: ["output"], async run() { return { output: { data: new Float32Array(1000 * 128) } }; } }; } } };' + ' '.repeat(900),
		'utf8',
	);
	const fakeWasm = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00]);
	const storage = Object.create({
		getItem(k) { return this[k] ?? null; },
		setItem(k, v) { this[k] = v; },
		removeItem(k) { delete this[k]; },
	});
	storage['hubertfa-lyrics-amll-enabled'] = 'false';
	storage['hubertfa-lyrics-cross-platform-enabled'] = 'false';
	storage['hubertfa-lyrics-local-onnx-enabled'] = 'false';
	const window = { setTimeout, clearTimeout };
	const fakeURL = class FakeURL extends URL {
		static createObjectURL() { return 'blob:fake-wasm'; }
	};
	vm.runInNewContext(MAIN_BUNDLE, {
		window,
		localStorage: storage,
		console,
		Blob,
		Event,
		AbortController,
		TextDecoder,
		URL: fakeURL,
		document: { dispatchEvent() {}, getElementById() { return null; } },
		fetch: async () => { throw new Error('unexpected global fetch'); },
	});
	const { neri } = window.rnpLyricAlignerBridge;
	const fetchImpl = async (url) => {
		const u = String(url);
		fetchedUrls.push(u);
		if (u.endsWith('ort.min.js')) {
			return { ok: true, status: 200, async arrayBuffer() { return fakeOrtJs.buffer.slice(fakeOrtJs.byteOffset, fakeOrtJs.byteOffset + fakeOrtJs.byteLength); } };
		}
		if (u.endsWith('ort-wasm-simd.wasm')) {
			return { ok: true, status: 200, async arrayBuffer() { return fakeWasm.buffer.slice(fakeWasm.byteOffset, fakeWasm.byteOffset + fakeWasm.byteLength); } };
		}
		if (u.includes('nla-pron-v3.bin')) {
			return { ok: true, status: 200, async arrayBuffer() { return pronBin.buffer.slice(pronBin.byteOffset, pronBin.byteOffset + pronBin.byteLength); } };
		}
		return { ok: true, status: 200, async arrayBuffer() { return new Uint8Array([1, 2, 3, 4]).buffer; } };
	};

	const ok1 = await neri.initLocalOnnxEngine({ fetchImpl });
	assert.equal(ok1, true);
	assert.equal(fetchedUrls.length, 4, `expected 4 fetches (model, pron, ort.min.js, ort-wasm-simd.wasm), got ${fetchedUrls.length}`);
	assert.equal(window.ort.env.wasm.wasmPaths['ort-wasm-simd.wasm'], 'blob:fake-wasm');
	assert.equal(window.ort.env.wasm.wasmPaths['ort-wasm.wasm'], 'blob:fake-wasm');

	// Simulate restart with cleared window.ort: must succeed completely offline (0 fetches)
	window.ort = null;
	fetchedUrls.length = 0;
	const ok2 = await neri.initLocalOnnxEngine({ fetchImpl });
	assert.equal(ok2, true);
	assert.equal(fetchedUrls.length, 0, `expected 0 fetches on cached offline reload, got: ${fetchedUrls.join(', ')}`);
	assert.equal(window.ort.env.wasm.wasmPaths['ort-wasm-simd.wasm'], 'blob:fake-wasm');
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
					if (createAttempt === 1) {
						throw new Error('Protobuf parsing failed');
					}
					return { inputNames: ['mel'], outputNames: ['output'], async run() { return { output: { data: new Float32Array(1000 * 128) } }; } };
				},
			},
		},
	};
	vm.runInNewContext(MAIN_BUNDLE, {
		window,
		localStorage: storage,
		console,
		Blob,
		Event,
		AbortController,
		URL,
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
