const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test } = require('node:test');

const ptsRoot = path.resolve(__dirname, '../../.cache/HubertFA/pts-check');

async function replayTrace(traceRelPath, lines, { expectedStarts, forbiddenStarts = [] }) {
	const trace = JSON.parse(fs.readFileSync(path.join(ptsRoot, traceRelPath), 'utf8').replace(/^\uFEFF/, ''));
	const storage = Object.create({
		getItem(k) { return this[k] ?? null; },
		setItem(k, v) { this[k] = v; },
		removeItem(k) { delete this[k]; },
	});
	const playing = { trackFileType: 'online', resourceTrackId: 456 };
	const store = { getState: () => ({ playing }), subscribe() {} };
	const callbacks = new Map();
	const channel = {
		call() {},
		registerCall: {
			__rnpMultiplexer: {
				addListener(name, cb) { callbacks.set(name, cb); },
				removeListener(name) { callbacks.delete(name); },
			},
		},
	};

	let simNow = 0;
	const submitted = [];
	const window = { setTimeout() {}, clearTimeout() {} };
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'), {
		window,
		channel,
		localStorage: storage,
		console,
		Blob,
		Event,
		performance: { now: () => simNow },
		document: {
			dispatchEvent() {},
			getElementById: () => ({
				_reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } },
			}),
		},
		betterncm: { fs: { readFileText: () => 'test-key' } },
		async fetch(_url, opts) {
			const buf = Buffer.from(await opts.body.arrayBuffer());
			const nl = buf.indexOf(10);
			const meta = JSON.parse(buf.subarray(0, nl).toString('utf8'));
			const pcmBytes = buf.length - nl - 1;
			submitted.push({ start: meta.start, length: meta.length, pcmBytes });
			return {
				ok: true,
				status: 200,
				async json() {
					return [{ text: meta.text[0], start_ms: meta.start, end_ms: meta.start + meta.length, start_char: 0, end_char: 1 }];
				},
			};
		},
	});

	const abort = new AbortController();
	const api = window.rnpLyricAlignerBridge;
	await api.alignLyrics({ songId: '456', lines, signal: abort.signal });

	const onProgress = callbacks.get('audioplayer.onPlayProgress');
	const onAudio = callbacks.get('audioplayer.onAudioData');
	assert.ok(onProgress && onAudio, 'Listeners should be registered');

	for (const row of trace.rows) {
		if (row[0] === 'p') {
			simNow = row[1];
			onProgress(456, row[2]);
		} else if (row[0] === 'a') {
			simNow = row[1];
			const pts = row[2];
			const frames = Math.round(row[3]);
			if (!Number.isFinite(frames) || frames <= 0) continue;
			const stereo = new Int16Array(frames * 2);
			onAudio({ pts, data: stereo.buffer });
		}
	}

	// Let queued async fetch promises drain.
	for (let i = 0; i < 10; i++) {
		await new Promise((r) => setImmediate(r));
	}
	abort.abort();
	assert.equal(callbacks.size, 0, 'Listeners should be cleaned up on abort');

	const gotStarts = submitted.map((s) => s.start).sort((a, b) => a - b);
	for (const st of expectedStarts) {
		const hit = submitted.find((s) => s.start === st);
		assert.ok(hit, `Expected line starting at ${st}ms to be submitted; got [${gotStarts.join(', ')}]`);
		assert.equal(hit.pcmBytes, hit.length * 48 * 2, `PCM byte length mismatch for line at ${st}ms`);
	}
	for (const st of forbiddenStarts) {
		assert.ok(!submitted.some((s) => s.start === st), `Line spanning seek at ${st}ms must NOT be submitted`);
	}
	return submitted;
}

const hasTrace = (rel) => fs.existsSync(path.resolve(__dirname, '../../.cache/HubertFA/pts-check', rel));

test('trace 1 (pre-tweaks, PTS -973ms): both continuous lines submit with exact PCM length', { skip: !hasTrace('trace.json') }, async () => {
	const lines = [
		{ time: 82000, duration: 5000, originalLyric: '测试第一句歌词' },
		{ time: 89000, duration: 6000, originalLyric: '测试第二句歌词' },
	];
	const submitted = await replayTrace('trace.json', lines, { expectedStarts: [82000, 89000] });
	assert.equal(submitted.length, 2);
});

test('trace 2 (pre-tweaks, 2 seeks): line spanning seek is dropped, post-seek lines submit', { skip: !hasTrace('repeat/trace.json') }, async () => {
	const lines = [
		{ time: 17000, duration: 4000, originalLyric: '跨越拖动的一句' },
		{ time: 33000, duration: 5000, originalLyric: '拖动后的第一句' },
		{ time: 40000, duration: 5000, originalLyric: '拖动后的第二句' },
	];
	await replayTrace('repeat/trace.json', lines, {
		expectedStarts: [33000, 40000],
		forbiddenStarts: [17000],
	});
});

test('trace 3 (NCM Tweaks 0.4.4, PTS +310ms): all 3 lines submit cleanly without seek resets', { skip: !hasTrace('after-tweaks/trace.json') }, async () => {
	const lines = [
		{ time: 72000, duration: 5000, originalLyric: '补丁后第一句歌词' },
		{ time: 78000, duration: 5000, originalLyric: '补丁后第二句歌词' },
		{ time: 85000, duration: 5000, originalLyric: '补丁后第三句歌词' },
	];
	const submitted = await replayTrace('after-tweaks/trace.json', lines, { expectedStarts: [72000, 78000, 85000] });
	assert.equal(submitted.length, 3);
});

async function createStreamHarness(lines) {
	const callbacks = new Map();
	const submitted = [];
	let simNow = 0;
	const playing = { trackFileType: 'online', resourceTrackId: 456 };
	const store = { getState: () => ({ playing }), subscribe() {} };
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
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'), {
		window,
		channel,
		localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
		console,
		Blob,
		Event,
		performance: { now: () => simNow },
		document: {
			dispatchEvent() {},
			getElementById: () => ({
				_reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } },
			}),
		},
		betterncm: { fs: { readFileText: () => 'test-key' } },
		async fetch(_url, opts) {
			const buf = Buffer.from(await opts.body.arrayBuffer());
			const nl = buf.indexOf(10);
			const meta = JSON.parse(buf.subarray(0, nl).toString('utf8'));
			submitted.push({ start: meta.start, length: meta.length });
			return {
				ok: true,
				status: 200,
				async json() {
					return [{ text: meta.text[0], start_ms: meta.start, end_ms: meta.start + meta.length, start_char: 0, end_char: 1 }];
				},
			};
		},
	});
	const abort = new AbortController();
	await window.rnpLyricAlignerBridge.alignLyrics({ songId: '456', lines, signal: abort.signal });
	return {
		callbacks,
		submitted,
		abort,
		setNow: (v) => { simNow = v; },
		drain: async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); },
	};
}

test('onSeek discards stale pre-seek tail packet and submits new target line cleanly', async () => {
	const lines = [
		{ time: 20000, duration: 2000, originalLyric: '旧位置歌词' },
		{ time: 60000, duration: 5000, originalLyric: '新位置歌词' },
	];
	const h = await createStreamHarness(lines);
	const onSeek = h.callbacks.get('audioplayer.onSeek');
	const onAudio = h.callbacks.get('audioplayer.onAudioData');
	assert.ok(onSeek && onAudio, 'onSeek and onAudioData must be registered');

	h.setNow(1000);
	onAudio({ pts: 19900, data: new Int16Array(48 * 100 * 2).buffer });
	// User seeks to 60s
	h.setNow(1050);
	onSeek(456, 0, 0, 60);
	// Stale tail packet from 20s arrives 50ms later -> must be dropped
	h.setNow(1100);
	onAudio({ pts: 20000, data: new Int16Array(48 * 2000 * 2).buffer });
	// Actual post-seek packets arrive for 60s..65s
	h.setNow(1150);
	onAudio({ pts: 60000, data: new Int16Array(48 * 5000 * 2).buffer });
	await h.drain();
	h.abort.abort();
	assert.equal(h.callbacks.size, 0);
	assert.deepEqual(h.submitted.map((s) => s.start), [60000]);
});

test('onPlayState pause mid-line clears active buffer so small forward nudge does not submit partial line', async () => {
	const lines = [{ time: 10000, duration: 4000, originalLyric: '暂停测试歌词' }];
	const h = await createStreamHarness(lines);
	const onPlayState = h.callbacks.get('audioplayer.onPlayState');
	const onAudio = h.callbacks.get('audioplayer.onAudioData');
	assert.ok(onPlayState && onAudio, 'onPlayState and onAudioData must be registered');

	h.setNow(1000);
	onAudio({ pts: 10000, data: new Int16Array(48 * 2000 * 2).buffer });
	// Pause mid-line, wait 3s, then nudge forward 100ms inside the same line
	h.setNow(3000);
	onPlayState(456, 'pause');
	h.setNow(6000);
	onAudio({ pts: 12100, data: new Int16Array(48 * 1900 * 2).buffer });
	await h.drain();
	h.abort.abort();
	assert.equal(h.callbacks.size, 0);
	assert.equal(h.submitted.length, 0, 'partial line after pause + 100ms nudge must NOT be submitted');
});

test('heartbeat re-enables AudioData when stalled or waiting and avoids [0]/[1] race on online restart', async () => {
	const callbacks = new Map();
	const enableCalls = [];
	const intervals = [];
	let simNow = 0;
	const playing = { trackFileType: 'online', resourceTrackId: 456 };
	const store = { getState: () => ({ playing }), subscribe() {} };
	const channel = {
		call(name, _cb, args) {
			if (name === 'audioplayer.enableAudioData') enableCalls.push(args[0]);
		},
		registerCall: {
			__rnpMultiplexer: {
				addListener(name, cb) { callbacks.set(name, cb); },
				removeListener(name) { callbacks.delete(name); },
			},
		},
	};
	const window = {
		setTimeout() {},
		clearTimeout() {},
		setInterval(fn, ms) {
			const entry = { fn, ms, cleared: false };
			intervals.push(entry);
			return entry;
		},
		clearInterval(entry) {
			if (entry) entry.cleared = true;
		},
	};
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'), {
		window,
		channel,
		localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
		console,
		Blob,
		Event,
		performance: { now: () => simNow },
		document: {
			dispatchEvent() {},
			getElementById: () => ({
				_reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } },
			}),
		},
		betterncm: { fs: { readFileText: () => 'test-key' } },
		fetch: async () => ({ ok: true, status: 200, async json() { return []; } }),
	});

	const lines = [{ time: 10000, duration: 4000, originalLyric: '心跳测试歌词' }];
	const abort1 = new AbortController();
	await window.rnpLyricAlignerBridge.alignLyrics({ songId: '456', lines, signal: abort1.signal });
	assert.deepEqual(enableCalls, [1]);

	// Starting a second online session must NOT emit [0] before [1]
	const abort2 = new AbortController();
	await window.rnpLyricAlignerBridge.alignLyrics({ songId: '456', lines, signal: abort2.signal });
	assert.deepEqual(enableCalls, [1, 1]);
	assert.equal(intervals[0].cleared, true);

	// Still waiting for audio -> heartbeat re-enables [1]
	const activeTimer = intervals.find((t) => !t.cleared && t.ms === 1500);
	assert.ok(activeTimer, 'expected 1500ms heartbeat interval');
	activeTimer.fn();
	assert.deepEqual(enableCalls, [1, 1, 1]);

	// Receiving audio stops unnecessary retries, then stalling while progress moves triggers retry
	simNow = 1000;
	callbacks.get('audioplayer.onPlayProgress')(456, 10.0);
	callbacks.get('audioplayer.onAudioData')({ pts: 10000, data: new Int16Array(960).buffer });
	simNow = 1500;
	activeTimer.fn();
	assert.deepEqual(enableCalls, [1, 1, 1]);

	simNow = 3000;
	callbacks.get('audioplayer.onPlayProgress')(456, 12.0);
	activeTimer.fn();
	assert.deepEqual(enableCalls, [1, 1, 1, 1]);

	abort2.abort();
	assert.equal(activeTimer.cleared, true);
	assert.equal(enableCalls[enableCalls.length - 1], 0);
});
