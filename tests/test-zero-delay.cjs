const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test } = require('node:test');

function createHarness({ playing, playingList, readLocal, fetchImpl, initialStorage } = {}) {
	const storage = Object.create({
		getItem(k) { return this[k] ?? null; },
		setItem(k, v) { this[k] = v; },
		removeItem(k) { delete this[k]; },
	});
	storage['hubertfa-lyrics-amll-enabled'] = 'false';
	if (initialStorage) Object.assign(storage, initialStorage);
	const callbacks = new Map();
	const timers = [];
	const state = {
		playing: playing || { trackFileType: 'online', resourceTrackId: 789 },
		...(playingList ? { playingList } : {}),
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
	const window = {
		setTimeout(fn, delay) {
			const entry = { fn, delay, cancelled: false };
			timers.push(entry);
			return entry;
		},
		clearTimeout(entry) {
			if (entry) entry.cancelled = true;
		},
		...(readLocal ? { rnpLocalLyricsBridge: { readLocal } } : {}),
	};
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'), {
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
		fetch: fetchImpl || (async () => { throw new Error('unexpected fetch'); }),
	});
	return { api: window.rnpLyricAlignerBridge, storage, callbacks, timers, state };
}

function parseYrcWords(yrc) {
	return [...String(yrc).matchAll(/\((\d+),(\d+),0\)([^(\n]*)/g)].map((m) => ({
		time: Number(m[1]),
		duration: Number(m[2]),
		text: m[3],
	}));
}

test('layer 1: phoneme-weighted prediction emits immediately without persisting to localStorage', async () => {
	const updates = [];
	const h = createHarness();
	const abort = new AbortController();
	const lines = [
		{ time: 1000, duration: 4000, originalLyric: '你好，beautiful world' },
		{ time: 6000, duration: 3000, originalLyric: 'キミと未来へ' },
	];
	await h.api.alignLyrics({ songId: '789', lines, signal: abort.signal, onUpdate: (u) => updates.push(u) });
	abort.abort();

	assert.equal(updates.length, 1);
	assert.equal(updates[0].source.predicted, true);
	assert.equal(updates[0].source.name, 'LyricAligner(音素)');
	assert.equal(Object.keys(h.storage).filter((k) => k.startsWith('hubertfa-lyrics-timing-')).length, 0, 'predicted timings must never be persisted');

	const rows = updates[0].yrc.lyric.split('\n');
	assert.equal(rows.length, 2);
	const words0 = parseYrcWords(rows[0]);
	assert.ok(words0.length >= 4);
	// Monotonic check & phrase-final lengthening (world > single CJK char)
	for (let i = 1; i < words0.length; i++) {
		assert.ok(words0[i].time >= words0[i - 1].time + words0[i - 1].duration);
	}
	const cjkChar = words0.find((w) => w.text === '你');
	const lastWord = words0[words0.length - 1];
	assert.ok(lastWord.duration > cjkChar.duration, `expected final word (${lastWord.duration}ms) > CJK char (${cjkChar.duration}ms)`);
});

test('layer 2: aligning first chorus immediately projects scaled real timing onto identical future chorus', async () => {
	const updates = [];
	const h = createHarness({
		fetchImpl: async () => ({
			ok: true,
			status: 200,
			async json() {
				// Skewed real timing: char 0 takes 25% (1000ms), char 1 takes 75% (3000ms)
				return [
					{ start_char: 0, end_char: 1, start_ms: 1000, end_ms: 2000 },
					{ start_char: 1, end_char: 2, start_ms: 2000, end_ms: 5000 },
				];
			},
		}),
	});
	const abort = new AbortController();
	const lines = [
		{ time: 1000, duration: 4000, originalLyric: '副歌' },
		{ time: 10000, duration: 2000, originalLyric: '副歌' },
	];
	await h.api.alignLyrics({ songId: '789', lines, signal: abort.signal, onUpdate: (u) => updates.push(u) });
	const onProgress = h.callbacks.get('audioplayer.onPlayProgress');
	const onAudio = h.callbacks.get('audioplayer.onAudioData');
	onProgress(789, 1.0);
	onAudio({ pts: 1000, data: new Int16Array(48 * 4000 * 2).buffer });
	for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
	abort.abort();

	const realUpdate = updates.find((u) => !u.source.predicted);
	assert.ok(realUpdate, 'expected real HubertFA update');
	assert.equal(realUpdate.source.name, 'LyricAligner(模型)');
	const rows = realUpdate.yrc.lyric.split('\n');
	assert.equal(rows.length, 2);
	const chorus2 = parseYrcWords(rows[1]);
	assert.equal(chorus2.length, 2);
	// Projected 25% / 75% onto 2000ms -> 500ms and 1500ms
	assert.equal(chorus2[0].time, 10000);
	assert.equal(chorus2[0].duration, 500);
	assert.equal(chorus2[1].time, 10500);
	assert.equal(chorus2[1].duration, 1500);
});

test('layer 3: anti-jump defers overwriting currently-sung line while saving real timing immediately', async () => {
	const updates = [];
	const h = createHarness({
		fetchImpl: async () => ({
			ok: true,
			status: 200,
			async json() {
				return [
					{ start_char: 0, end_char: 1, start_ms: 1000, end_ms: 1400 },
					{ start_char: 1, end_char: 2, start_ms: 1400, end_ms: 5000 },
				];
			},
		}),
	});
	const abort = new AbortController();
	const lines = [{ time: 1000, duration: 4000, originalLyric: '测试' }];
	await h.api.alignLyrics({ songId: '789', lines, signal: abort.signal, onUpdate: (u) => updates.push(u) });

	const predictedRow = updates[0].yrc.lyric;
	const onProgress = h.callbacks.get('audioplayer.onPlayProgress');
	const onAudio = h.callbacks.get('audioplayer.onAudioData');
	// Play line from 1000..5000 while playback cursor stays inside line window
	onProgress(789, 2.0);
	onAudio({ pts: 1000, data: new Int16Array(48 * 4000 * 2).buffer });
	// Re-report progress inside line window right after audio triggers fetch
	onProgress(789, 3.0);
	for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));

	// Real alignment MUST already be persisted even though UI display deferred
	const savedKeys = Object.keys(h.storage).filter((k) => k.startsWith('hubertfa-lyrics-timing-v4-'));
	assert.equal(savedKeys.length, 1);
	// Displayed YRC must still be predicted while cursor is inside line window
	assert.equal(updates[updates.length - 1].yrc.lyric, predictedRow);

	// Once playback advances past the line window, deferred real alignment flushes
	onProgress(789, 6.0);
	const latestWords = parseYrcWords(updates[updates.length - 1].yrc.lyric);
	assert.equal(latestWords[0].duration, 400);
	assert.equal(latestWords[1].duration, 3600);
	abort.abort();
});

test('layer 4: next unencrypted local track in queue is pre-aligned into memory cache', async () => {
	const nextPath = 'C:\\Music\\next-track.flac';
	let fetchCalls = 0;
	const h = createHarness({
		playing: { trackFileType: 'online', resourceTrackId: 789 },
		playingList: {
			currentIndex: 0,
			trackQueue: [
				{ id: 789 },
				{ id: 999, localTrack: { filename: nextPath, encryptFile: false } },
			],
		},
		readLocal: async (p) => (p === nextPath ? '[00:01.00]你好\n[00:05.00]世界' : ''),
		fetchImpl: async (url, opts) => {
			if (String(url).endsWith('/predict')) return { ok: true, status: 200, async json() { return []; } };
			fetchCalls += 1;
			const body = JSON.parse(opts.body);
			return {
				ok: true,
				status: 200,
				async json() {
					return [{ text: body.text[0], start_ms: body.start, end_ms: body.start + 500, start_char: 0, end_char: 1 }];
				},
			};
		},
	});
	const abort = new AbortController();
	await h.api.alignLyrics({
		songId: '789',
		lines: [{ time: 1000, duration: 3000, originalLyric: '在线歌曲' }],
		signal: abort.signal,
	});
	// Run the scheduled 1500ms pre-align timer
	const prealignTimer = h.timers.find((t) => !t.cancelled && t.delay === 1500);
	assert.ok(prealignTimer, 'expected pre-align timer to be scheduled');
	await prealignTimer.fn();
	assert.equal(fetchCalls, 2, 'expected 2 lines of next local track to be pre-aligned');

	// Now switch to that next local track and verify instant cache hit with 0 extra fetches
	h.state.playing = { trackFileType: 'local', curPlaying: { localTrack: { filename: nextPath, encryptFile: false } } };
	const cached = await h.api.alignLyrics({
		songId: '999',
		lines: [
			{ time: 1000, duration: 4000, originalLyric: '你好' },
			{ time: 5000, duration: 4000, originalLyric: '世界' },
		],
	});
	assert.ok(cached?.yrc?.lyric);
	assert.equal(fetchCalls, 2, 'switching to pre-aligned local track must hit cache with 0 new requests');
	abort.abort();
});

test('cache versioning uses legacy fallback over prediction, prioritizes same-song reuse over legacy, and deletes old song keys after v4 save', async () => {
	const storage = Object.create({
		getItem(k) { return this[k] ?? null; },
		setItem(k, v) { this[k] = v; },
		removeItem(k) { delete this[k]; },
	});
	storage['hubertfa-lyrics-amll-enabled'] = 'false';
	// Seed legacy v3 cache for song 789 (old timing) and another song 999 (must remain untouched)
	storage['hubertfa-lyrics-timing-v3-789-old'] = JSON.stringify({
		version: 'v3',
		pluginVersion: '0.3.0',
		alignVersion: '1',
		updatedAt: 1,
		entries: [
			[0, [{ start_char: 0, end_char: 2, start_ms: 1000, end_ms: 2500 }]],
			[1, [{ start_char: 0, end_char: 2, start_ms: 10000, end_ms: 11200 }]],
		],
	});
	storage['hubertfa-lyrics-timing-v3-999-other'] = JSON.stringify({
		version: 'v3',
		pluginVersion: '0.3.0',
		alignVersion: '1',
		updatedAt: 1,
		entries: [[0, [{ start_char: 0, end_char: 2, start_ms: 1000, end_ms: 2000 }]]],
	});

	const callbacks = new Map();
	const playing = { trackFileType: 'online', resourceTrackId: 789 };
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
	let backendVersion = '2';
	let fetchCount = 0;
	const loadPlugin = () => {
		const window = { setTimeout() {}, clearTimeout() {} };
		vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'), {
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
				if (String(url).includes('/api/plugin-cache/sync')) {
					return { ok: true, status: 200, async json() { return { ok: true }; } };
				}
				fetchCount += 1;
				return {
					ok: true,
					status: 200,
					headers: { get: (name) => (name === 'X-HubertFA-Align-Version' ? backendVersion : null) },
					async json() {
						// Skewed real timing: char 0 takes 25% (500ms), char 1 takes 75% (1500ms)
						return [
							{ start_char: 0, end_char: 1, start_ms: 1000, end_ms: 1500 },
							{ start_char: 1, end_char: 2, start_ms: 1500, end_ms: 3000 },
						];
					},
				};
			},
		});
		return window.rnpLyricAlignerBridge;
	};

	const api1 = loadPlugin();
	// Startup MUST preserve legacy keys so they can serve as Tier 3 fallback
	assert.ok(storage['hubertfa-lyrics-timing-v3-789-old'], 'legacy key must be kept until v4 replaces it');
	assert.ok(storage['hubertfa-lyrics-timing-v3-999-other'], 'other song legacy key must be kept');

	const lines = [
		{ time: 1000, duration: 2000, originalLyric: '副歌' },
		{ time: 10000, duration: 4000, originalLyric: '副歌' },
	];
	const updates1 = [];
	const abort1 = new AbortController();
	await api1.alignLyrics({ songId: '789', lines, signal: abort1.signal, onUpdate: (u) => updates1.push(u) });

	// Tier 3 (legacy cache) MUST be used instead of Tier 4 (phoneme prediction)
	assert.equal(updates1.length, 1);
	assert.equal(updates1[0].source.legacyCache, true);
	assert.equal(updates1[0].source.name, 'LyricAligner(模型 · 旧版缓存)');
	assert.equal(updates1[0].source.predicted, undefined);
	assert.ok(callbacks.size > 0, 'should still attach live watcher to generate v4 cache');

	// Align line 0 -> Tier 2 (same-song reuse) MUST override line 1's legacy cache (25%/75% of 4000ms = 1000ms/3000ms)
	callbacks.get('audioplayer.onPlayProgress')(789, 1.0);
	callbacks.get('audioplayer.onAudioData')({ pts: 1000, data: new Int16Array(48 * 2000 * 2).buffer });
	for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
	abort1.abort();

	const latestWords = parseYrcWords(updates1[updates1.length - 1].yrc.lyric.split('\n')[1]);
	assert.equal(latestWords.length, 2);
	assert.equal(latestWords[0].duration, 1000);
	assert.equal(latestWords[1].duration, 3000);

	// After v4 cache is written, song 789's legacy v3 key is deleted; song 999's stays intact
	const v4Keys = Object.keys(storage).filter((k) => k.startsWith('hubertfa-lyrics-timing-v4-'));
	assert.equal(v4Keys.length, 1);
	const envelope = JSON.parse(storage[v4Keys[0]]);
	assert.equal(envelope.version, 'v4');
	assert.equal(envelope.pluginVersion, '0.4.4');
	assert.equal(envelope.alignVersion, '2');
	assert.equal(typeof envelope.updatedAt, 'number');
	assert.equal(storage['hubertfa-lyrics-timing-v3-789-old'], undefined, 'old key for 789 must be deleted after v4 save');
	assert.ok(storage['hubertfa-lyrics-timing-v3-999-other'], 'old key for unrelated song 999 must stay');
	assert.equal(fetchCount, 1);

	// Bump stored alignVersion -> existing v4 serves as Tier 3 legacy fallback while rebuilding
	storage['hubertfa-lyrics-align-version'] = '3';
	backendVersion = '3';
	const api2 = loadPlugin();
	const updates2 = [];
	const abort2 = new AbortController();
	await api2.alignLyrics({ songId: '789', lines, signal: abort2.signal, onUpdate: (u) => updates2.push(u) });
	assert.equal(updates2[0].source.legacyCache, true);
	assert.equal(updates2[0].source.predicted, undefined);
	assert.ok(callbacks.size > 0);
	abort2.abort();

	// Brand-new song 555 with neither v4 nor legacy cache -> Tier 4 phoneme prediction
	playing.resourceTrackId = 555;
	const updates3 = [];
	const abort3 = new AbortController();
	await api2.alignLyrics({
		songId: '555',
		lines: [{ time: 1000, duration: 2000, originalLyric: '新歌歌词' }],
		signal: abort3.signal,
		onUpdate: (u) => updates3.push(u),
	});
	assert.equal(updates3[0].source.predicted, true);
	abort3.abort();
});

test('last line uses track remaining duration (capped at 15s) instead of hardcoded 4s, and caps prediction', async () => {
	const updates = [];
	const submitted = [];
	const h = createHarness({
		playing: { trackFileType: 'online', resourceTrackId: 789, curTrack: { duration: 200000 } },
		fetchImpl: async (_url, opts) => {
			const buf = Buffer.from(await opts.body.arrayBuffer());
			const nl = buf.indexOf(10);
			const meta = JSON.parse(buf.subarray(0, nl).toString('utf8'));
			submitted.push(meta);
			return {
				ok: true,
				status: 200,
				async json() {
					return [{ start_char: 0, end_char: 1, start_ms: meta.start, end_ms: meta.start + 1000 }];
				},
			};
		},
	});
	const abort = new AbortController();
	const lastText = '奪えない 心咲く花 The Roses';
	const lines = [{ time: 180000, duration: 0, originalLyric: lastText }];
	await h.api.alignLyrics({ songId: '789', lines, signal: abort.signal, onUpdate: (u) => updates.push(u) });

	// Initial prediction caps length instead of stretching across the entire 15s outro
	assert.equal(updates.length, 1);
	assert.equal(updates[0].source.predicted, true);
	assert.equal(updates[0].source.name, 'LyricAligner(音素)');
	const predLineMatch = updates[0].yrc.lyric.match(/^\[(\d+),(\d+)\]/);
	assert.ok(predLineMatch);
	assert.ok(Number(predLineMatch[2]) <= 9000, `expected predicted last-line duration <= 9000ms, got ${predLineMatch[2]}ms`);

	// Real capture uses min(200000 - 180000 - 500, 15000) = 15000ms window
	const onProgress = h.callbacks.get('audioplayer.onPlayProgress');
	const onAudio = h.callbacks.get('audioplayer.onAudioData');
	onProgress(789, 180.0);
	onAudio({ pts: 180000, data: new Int16Array(48 * 15000 * 2).buffer });
	for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
	abort.abort();

	assert.equal(submitted.length, 1);
	assert.equal(submitted[0].start, 180000);
	assert.equal(submitted[0].length, 15000);
	assert.equal('isLastLine' in submitted[0], false, 'isLastLine must not be sent to server');
});

test('pure-frontend prediction uses Chinese bitmaps, English weights, and Japanese romanLyric with zero /predict calls', async () => {
	const updates = [];
	let predictRequests = 0;
	const h = createHarness({
		fetchImpl: async (url) => {
			if (String(url).endsWith('/predict')) predictRequests += 1;
			throw new Error('offline');
		},
	});

	// Japanese romanLyric anchor alignment #1
	const jaLine1 = '心が震え出す 輝き繋いでいたい';
	const jaRoma1 = 'ko ko ro ga fu ru e da su ka ga ya ki tsu na i de i ta i';
	const jaSpans1 = h.api.predictLineAlignment(jaLine1, 0, 5000, { lang: 'ja', romanLyric: jaRoma1 });
	const byChar1 = new Map(jaSpans1.map((s) => [jaLine1.slice(s.start_char, s.end_char), s.end_ms - s.start_ms]));
	assert.ok(byChar1.get('心') > byChar1.get('が') * 2.2, `expected 心 (${byChar1.get('心')}) > が (${byChar1.get('が')}) * 2.2`);
	assert.ok(byChar1.get('輝') > byChar1.get('き') * 2.2, `expected 輝 (${byChar1.get('輝')}) > き (${byChar1.get('き')}) * 2.2`);

	// Japanese romanLyric anchor alignment #2 (mixed with English)
	const jaLine2 = '奪えない 心咲く花 The Roses';
	const jaRoma2 = 'u ba e na i ko ko ro sa ku ha na The Roses';
	const jaSpans2 = h.api.predictLineAlignment(jaLine2, 0, 5000, { lang: 'ja', romanLyric: jaRoma2 });
	const byChar2 = new Map(jaSpans2.map((s) => [jaLine2.slice(s.start_char, s.end_char), s.end_ms - s.start_ms]));
	assert.ok(byChar2.get('奪') > byChar2.get('え') * 1.5, `expected 奪 (${byChar2.get('奪')}) > え (${byChar2.get('え')}) * 1.5`);
	assert.ok(byChar2.get('花') > byChar2.get('く') * 1.5, `expected 花 (${byChar2.get('花')}) > く (${byChar2.get('く')}) * 1.5`);

	// Chinese exact long-final weighting (avoid phrase-final lengthening by placing test chars earlier)
	const zhLine = '光啊想你呀';
	const zhSpans = h.api.predictLineAlignment(zhLine, 0, 5000, { lang: 'zh' });
	const zhDur = (i) => zhSpans[i].end_ms - zhSpans[i].start_ms;
	assert.ok(zhDur(0) > zhDur(1), `expected 光 (${zhDur(0)}) > 啊 (${zhDur(1)})`);
	assert.ok(zhDur(2) > zhDur(3), `expected 想 (${zhDur(2)}) > 你 (${zhDur(3)})`);

	// English irregular word weighting (whole-word mode; avoid phrase-final lengthening with trailing filler)
	const enLine = 'beautiful through end';
	const enSpans = h.api.predictLineAlignment(enLine, 0, 5000, { lang: 'en', enSyllables: false });
	assert.ok(
		(enSpans[0].end_ms - enSpans[0].start_ms) > (enSpans[1].end_ms - enSpans[1].start_ms),
		'expected beautiful > through',
	);

	// Works completely offline inside alignLyrics with 0 /predict requests
	const abort = new AbortController();
	const lines = [{ time: 1000, duration: 4000, originalLyric: jaLine1, romanLyric: jaRoma1 }];
	await h.api.alignLyrics({ songId: '789', lines, signal: abort.signal, onUpdate: (u) => updates.push(u) });
	for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
	abort.abort();

	assert.equal(predictRequests, 0, 'must never send /predict requests to backend');
	assert.equal(updates.length, 1);
	assert.equal(updates[0].source.predicted, true);
	assert.equal(updates[0].source.name, 'LyricAligner(音素)');
	const words = parseYrcWords(updates[0].yrc.lyric);
	assert.equal(words[0].text, '心');
	assert.ok(words[0].duration > words[1].duration * 2.2, `expected 心 (${words[0].duration}) > が (${words[1].duration}) * 2.2`);
	assert.equal(Object.keys(h.storage).filter((k) => k.startsWith('hubertfa-lyrics-timing-')).length, 0);
});

test('clearLegacyCache removes only legacy and mismatched alignVersion entries while preserving current v4', () => {
	const h = createHarness({
		initialStorage: {
			'hubertfa-lyrics-align-version': '2',
			'hubertfa-lyrics-timing-v2-100-old': '[]',
			'hubertfa-lyrics-timing-v3-200-old': JSON.stringify({ version: 'v3', alignVersion: '1', entries: [] }),
			'hubertfa-lyrics-timing-v4-300-stale': JSON.stringify({ version: 'v4', alignVersion: '1', entries: [] }),
			'hubertfa-lyrics-timing-v4-400-current': JSON.stringify({ version: 'v4', alignVersion: '2', entries: [] }),
		},
	});

	assert.deepEqual({ ...h.api.getCacheStats() }, { current: 1, legacy: 3 });
	const removed = h.api.clearLegacyCache();
	assert.equal(removed, 3);
	assert.deepEqual({ ...h.api.getCacheStats() }, { current: 1, legacy: 0 });
	assert.ok(h.storage['hubertfa-lyrics-timing-v4-400-current']);
	assert.equal(h.storage['hubertfa-lyrics-timing-v2-100-old'], undefined);
	assert.equal(h.storage['hubertfa-lyrics-timing-v3-200-old'], undefined);
	assert.equal(h.storage['hubertfa-lyrics-timing-v4-300-stale'], undefined);
});

test('metadata/credit lines are filtered from prediction, alignment, and language detection', async () => {
	const submitted = [];
	const updates = [];
	const h = createHarness({
		playing: {
			trackFileType: 'online',
			resourceTrackId: 789,
			curTrack: { name: '晴天', artists: [{ name: '周杰伦' }] },
		},
		fetchImpl: async (_url, opts) => {
			const buf = Buffer.from(await opts.body.arrayBuffer());
			const nl = buf.indexOf(10);
			const meta = JSON.parse(buf.subarray(0, nl).toString('utf8'));
			submitted.push(meta);
			return {
				ok: true,
				status: 200,
				async json() {
					return [{ start_char: 0, end_char: 1, start_ms: meta.start, end_ms: meta.start + 500 }];
				},
			};
		},
	});

	// Filtered metadata lines
	const metaCases = [
		['作词 : 林夕', {}],
		['作曲/编曲：陈辉阳', {}],
		['Lyrics by John', {}],
		['OP：Sony Music', {}],
		['纯音乐，请欣赏', {}],
		['[Verse 1]', {}],
		['晴天 - 周杰伦', { idx: 0, timeMs: 0, songName: '晴天', artist: '周杰伦' }],
	];
	for (const [line, opts] of metaCases) {
		assert.equal(h.api.isMetadataLyricLine(line, opts), true, `expected metadata: ${line}`);
	}

	// Real lyrics must NOT be filtered
	for (const real of ['曲终人散', '词不达意', 'Love is music', '心が震え出す']) {
		assert.equal(h.api.isMetadataLyricLine(real, { idx: 3, timeMs: 12000, songName: '晴天', artist: '周杰伦' }), false, `expected real lyric: ${real}`);
	}

	// Inside alignLyrics: credits excluded from prediction and /pcm, and Japanese lang detection ignores credits
	const abort = new AbortController();
	const lines = [
		{ time: 0, duration: 1000, originalLyric: '晴天 - 周杰伦' },
		{ time: 1000, duration: 1000, originalLyric: '作词 : 林夕' },
		{ time: 2000, duration: 1000, originalLyric: '作曲/编曲：陈辉阳' },
		{ time: 3000, duration: 1000, originalLyric: 'Lyrics by John' },
		{ time: 4000, duration: 1000, originalLyric: '[Verse 1]' },
		{ time: 5000, duration: 2000, originalLyric: '心が震え出す' },
	];
	await h.api.alignLyrics({ songId: '789', lines, signal: abort.signal, onUpdate: (u) => updates.push(u) });

	// Metadata lines remain single whole-line fallback in YRC, never split word-by-word
	assert.equal(updates.length, 1);
	const rows = updates[0].yrc.lyric.split('\n');
	assert.equal(rows.length, lines.length);
	for (let i = 0; i < 5; i++) {
		assert.equal(parseYrcWords(rows[i]).length, 1, `metadata row ${i} should not be word-split: ${rows[i]}`);
	}
	assert.ok(parseYrcWords(rows[5]).length > 1, 'real lyric row should be word-split');

	// Only real lyric line submits to /pcm, with detected lang='ja'
	const onProgress = h.callbacks.get('audioplayer.onPlayProgress');
	const onAudio = h.callbacks.get('audioplayer.onAudioData');
	onProgress(789, 0.0);
	onAudio({ pts: 0, data: new Int16Array(48 * 7000 * 2).buffer });
	for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
	abort.abort();

	assert.equal(submitted.length, 1);
	assert.equal(submitted[0].text, '心が震え出す');
	assert.equal(submitted[0].lang, 'ja');
});

test('korean, french, and rap detection + pure-frontend prediction', async () => {
	const h = createHarness();

	// Language detection
	assert.equal(h.api.detectSongLanguage([{ time: 0, originalLyric: '사랑해요 영원히 너와 함께' }]), 'ko');
	assert.equal(h.api.detectSongLanguage([{ time: 0, originalLyric: "Je t'aime toujours mon cœur" }]), 'fr');

	// Rap detection
	assert.equal(
		h.api.isRapLine('one two three four five six seven eight nine ten', 1500),
		true,
		'high word-rate line should be detected as rap',
	);
	assert.equal(
		h.api.isRapLine('slow gentle line', 4000),
		false,
		'slow singing line should not be detected as rap',
	);

	// Korean batchim + compound vowel weight > open syllable
	const koLine = '사랑해';
	const koSpans = h.api.predictLineAlignment(koLine, 0, 3000, { lang: 'ko' });
	assert.equal(koSpans.length, 3);
	const koDur = (i) => koSpans[i].end_ms - koSpans[i].start_ms;
	// 랑 (batchim) > 사 (open syllable)
	assert.ok(koDur(1) > koDur(0), `expected 랑 (${koDur(1)}) > 사 (${koDur(0)})`);

	// French diacritics tokenized cleanly & multi-syllable > short article
	const frLine = 'éternellement je fin';
	const frSpans = h.api.predictLineAlignment(frLine, 0, 4000, { lang: 'fr' });
	assert.equal(frSpans.length, 3);
	assert.equal(frLine.slice(frSpans[0].start_char, frSpans[0].end_char), 'éternellement');
	assert.ok(
		(frSpans[0].end_ms - frSpans[0].start_ms) > (frSpans[1].end_ms - frSpans[1].start_ms),
		'expected éternellement > je',
	);
});

test('Japanese kanji without romanLyric calls /predict fallback and degrades cleanly offline', async () => {
	// 1. Without romanLyric + online backend -> calls /predict once and upgrades prediction without persisting
	let predictCalls = 0;
	const updates = [];
	const h = createHarness({
		fetchImpl: async (url, opts) => {
			if (String(url).endsWith('/predict')) {
				predictCalls += 1;
				const body = JSON.parse(opts.body);
				assert.equal(body.lang, 'ja');
				assert.equal(body.lines.length, 1);
				assert.equal(body.lines[0].text, '心が震え出す');
				return {
					ok: true,
					status: 200,
					headers: { get: (n) => (n === 'X-HubertFA-Align-Version' ? '2' : null) },
					async json() {
						return [[0, [
							{ start_char: 0, end_char: 1, start_ms: 1080, end_ms: 2800 },
							{ start_char: 1, end_char: 2, start_ms: 2800, end_ms: 3400 },
						]]];
					},
				};
			}
			throw new Error('unexpected non-predict fetch');
		},
	});
	const abort = new AbortController();
	const linesNoRoma = [
		{ time: 1000, duration: 3000, originalLyric: '心が震え出す' },
		{ time: 4500, duration: 2000, originalLyric: 'きみとずっと' }, // kana-only: must not be sent
	];
	await h.api.alignLyrics({ songId: '789', lines: linesNoRoma, signal: abort.signal, onUpdate: (u) => updates.push(u) });
	for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
	abort.abort();

	assert.equal(predictCalls, 1);
	assert.ok(updates.length >= 2);
	const words = parseYrcWords(updates[updates.length - 1].yrc.lyric.split('\n')[0]);
	assert.equal(words[0].text, '心');
	assert.equal(words[0].duration, 1720);
	assert.equal(Object.keys(h.storage).filter((k) => k.startsWith('hubertfa-lyrics-timing-')).length, 0);

	// 2. Without romanLyric + offline backend -> silently keeps local frontend prediction
	const offlineUpdates = [];
	const hOff = createHarness({
		fetchImpl: async () => { throw new Error('offline'); },
	});
	const abortOff = new AbortController();
	await hOff.api.alignLyrics({
		songId: '789',
		lines: [{ time: 1000, duration: 3000, originalLyric: '心が震え出す' }],
		signal: abortOff.signal,
		onUpdate: (u) => offlineUpdates.push(u),
	});
	for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
	abortOff.abort();
	assert.equal(offlineUpdates.length, 1);
	assert.equal(offlineUpdates[0].source.name, 'LyricAligner(音素)');

	// 3. With romanLyric -> zero /predict requests
	let romaPredictCalls = 0;
	const hRoma = createHarness({
		fetchImpl: async (url) => {
			if (String(url).endsWith('/predict')) romaPredictCalls += 1;
			throw new Error('offline');
		},
	});
	const abortRoma = new AbortController();
	await hRoma.api.alignLyrics({
		songId: '789',
		lines: [{ time: 1000, duration: 3000, originalLyric: '心が震え出す', romanLyric: 'ko ko ro ga fu ru e da su' }],
		signal: abortRoma.signal,
		onUpdate: () => {},
	});
	for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r));
	abortRoma.abort();
	assert.equal(romaPredictCalls, 0);
});

test('API interception injects YRC on fetch when enabled and passes through when disabled', async () => {
	const makeApiHarness = (interceptSetting, origFetch) => {
		const storage = Object.create({
			getItem(k) { return this[k] ?? null; },
			setItem(k, v) { this[k] = v; },
			removeItem(k) { delete this[k]; },
		});
		if (interceptSetting !== undefined) storage['hubertfa-lyrics-intercept-api'] = interceptSetting;
		const windowObj = {
			fetch: origFetch,
			setTimeout() { return 0; },
			clearTimeout() {},
		};
		const store = { getState: () => ({ playing: { trackFileType: 'online', resourceTrackId: 555 } }), subscribe() {} };
		const channel = {
			call() {},
			registerCall: Object.assign(() => {}, {
				__rnpMultiplexer: { addListener() {}, removeListener() {} },
			}),
		};
		vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'), {
			window: windowObj,
			channel,
			localStorage: storage,
			console,
			Blob,
			Event,
			AbortController,
			Response,
			Headers,
			performance: { now: () => 0 },
			document: {
				dispatchEvent() {},
				getElementById: () => ({
					_reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } },
				}),
			},
			betterncm: { fs: { readFileText: () => 'test-key' } },
			fetch: origFetch,
		});
		return { windowObj, storage, api: windowObj.rnpLyricAlignerBridge };
	};

	const lyricUrl = 'https://music.163.com/api/song/lyric/v1?id=555';
	const makeResp = (obj) => new Response(JSON.stringify(obj), {
		status: 200,
		headers: { 'content-type': 'application/json' },
	});

	// 1. Disabled by default -> leaves response completely untouched
	const hOff = makeApiHarness('false', async () => makeResp({
		lrc: { lyric: '[00:01.00]心が震え出す\n[00:05.00]輝き繋いでいたい' },
	}));
	const offJson = await (await hOff.windowObj.fetch(lyricUrl)).json();
	assert.equal(offJson.yrc, undefined, 'must not inject YRC when intercept-api is false');

	// 2. Enabled -> injects YRC using romalrc mora weights when yrc is empty
	const hOn = makeApiHarness('true', async (url) => {
		if (String(url).includes('.ttml')) return new Response('', { status: 404 });
		return makeResp({
			lrc: { lyric: '[00:01.00]心が震え出す\n[00:05.00]輝き繋いでいたい' },
			romalrc: { lyric: '[00:01.00]ko ko ro ga fu ru e da su\n[00:05.00]ka ga ya ki tsu na i de i ta i' },
		});
	});
	const onJson = await (await hOn.windowObj.fetch(lyricUrl)).json();
	assert.ok(onJson.yrc?.lyric, 'expected injected yrc.lyric');
	assert.equal(onJson.source?.name, 'LyricAligner(音素)');
	assert.equal(onJson.source?.externalAligner, true);
	assert.equal(onJson.source?.apiIntercepted, true);
	const words0 = parseYrcWords(onJson.yrc.lyric.split('\n')[0]);
	assert.ok(words0[0].duration > words0[1].duration * 2.2, `expected 心 (${words0[0].duration}) > が (${words0[1].duration}) * 2.2`);

	// 3. Existing official YRC must never be overwritten
	const officialYrc = '[1000,1000](1000,1000,0)官方逐字';
	const untouched = hOn.api.injectYrcIntoApiResponse(lyricUrl, {
		lrc: { lyric: '[00:01.00]官方逐字' },
		yrc: { lyric: officialYrc },
	});
	assert.equal(untouched.modified, false);
	assert.equal(untouched.data.yrc.lyric, officialYrc);

	// 4. Cloud API plain-string lrc returns plain-string yrc
	const cloudRes = hOn.api.injectYrcIntoApiResponse(
		'https://music.163.com/api/cloud/lyric/get?songId=555',
		{ lrc: '[00:01.00]你好世界\n[00:05.00]再见' },
	);
	assert.equal(cloudRes.modified, true);
	assert.equal(typeof cloudRes.data.yrc, 'string');
	assert.equal(parseYrcWords(cloudRes.data.yrc).length, 6);
	assert.ok(parseYrcWords(cloudRes.data.yrc)[0].time >= 1000);
});

test('version compatibility checks handle semver, API range, and legacy server', () => {
	const { api } = createHarness();
	assert.equal(api.version, '0.4.4');
	assert.equal(api.apiVersion, 1);
	assert.equal(api.minServerVersion, '0.3.0');
	assert.equal(api.compareSemver('0.3.0', '0.3.0'), 0);
	assert.equal(api.compareSemver('0.3.2', '0.3.0'), 1);
	assert.equal(api.compareSemver('0.2.9', '0.3.0'), -1);

	const ok = api.evaluateServerCompat({ serverVersion: '0.3.0', apiVersion: 1, minPluginVersion: '0.3.0' });
	assert.equal(ok.compatible, true);
	assert.equal(ok.level, 'ok');

	const srvOld = api.evaluateServerCompat({ serverVersion: '0.2.0', apiVersion: 1, minPluginVersion: '0.2.0' });
	assert.equal(srvOld.compatible, false);
	assert.equal(srvOld.level, 'incompatible');

	const pluginOld = api.evaluateServerCompat({ serverVersion: '0.5.0', apiVersion: 1, minPluginVersion: '0.5.0' });
	assert.equal(pluginOld.compatible, false);
	assert.equal(pluginOld.level, 'incompatible');

	const apiOld = api.evaluateServerCompat({ serverVersion: '0.3.0', apiVersion: 0, minPluginVersion: '0.3.0' });
	assert.equal(apiOld.compatible, false);
	assert.equal(apiOld.level, 'incompatible');

	const apiNew = api.evaluateServerCompat({ serverVersion: '1.0.0', apiVersion: 2, minPluginVersion: '0.3.0' });
	assert.equal(apiNew.compatible, false);
	assert.equal(apiNew.level, 'incompatible');

	const legacy = api.evaluateServerCompat({ alignVersion: '1' });
	assert.equal(legacy.compatible, true);
	assert.equal(legacy.level, 'warn');
});

test('interlude lines cap predicted vocal duration and preserve instrumental gap', async () => {
	const updates = [];
	const h = createHarness({
		playing: { trackFileType: 'online', resourceTrackId: 901, curTrack: { duration: 180000 } },
		fetchImpl: async () => new Promise(() => {}),
	});
	const abort = new AbortController();
	const lines = [
		{ time: 10000, duration: 3200, originalLyric: '第一句正常的歌词' },
		{ time: 13200, duration: 3200, originalLyric: '第二句正常的歌词' },
		{ time: 16400, duration: 3200, originalLyric: '第三句正常的歌词' },
		{ time: 19600, duration: 3200, originalLyric: '第四句正常的歌词' },
		{ time: 22800, duration: 28000, originalLyric: '间奏前最后一句词' },
		{ time: 50800, duration: 3500, originalLyric: '间奏后第一句歌词' },
	];
	await h.api.alignLyrics({ songId: '901', lines, signal: abort.signal, onUpdate: (u) => updates.push(u) });
	abort.abort();

	assert.equal(updates.length, 1);
	const rows = updates[0].yrc.lyric.split('\n');
	assert.equal(rows.length, 6);
	const preMatch = rows[4].match(/^\[(\d+),(\d+)\]/);
	const postMatch = rows[5].match(/^\[(\d+),(\d+)\]/);
	assert.ok(preMatch && postMatch);
	const preStart = Number(preMatch[1]);
	const preDur = Number(preMatch[2]);
	const postStart = Number(postMatch[1]);
	const postDur = Number(postMatch[2]);
	assert.ok(preDur <= 6500, `expected pre-interlude duration <= 6500ms, got ${preDur}ms`);
	assert.ok(postStart - (preStart + preDur) >= 20000, `expected >= 20000ms gap, got ${postStart - (preStart + preDur)}ms`);
	assert.ok(postDur >= 2800 && postDur <= 3500, `expected normal post-interlude duration, got ${postDur}ms`);
});

test('chorus projection across interludes avoids stretching and squishing', async () => {
	const text = '副歌重复的一句词';
	const makeChorusTest = async (lines, firstIdx, secondIdx) => {
		const updates = [];
		const h = createHarness({
			playing: { trackFileType: 'online', resourceTrackId: 902, curTrack: { duration: 180000 } },
			fetchImpl: async (_url, opts) => {
				const buf = Buffer.from(await opts.body.arrayBuffer());
				const nl = buf.indexOf(10);
				const meta = JSON.parse(buf.subarray(0, nl).toString('utf8'));
				const chars = Array.from(meta.text);
				return {
					ok: true,
					status: 200,
					async json() {
						return chars.map((ch, i) => ({
							text: ch,
							start_char: i,
							end_char: i + 1,
							start_ms: meta.start + 50 + i * 400,
							end_ms: meta.start + 50 + (i + 1) * 400,
						}));
					},
				};
			},
		});
		const abort = new AbortController();
		await h.api.alignLyrics({ songId: '902', lines, signal: abort.signal, onUpdate: (u) => updates.push(u) });
		const onProgress = h.callbacks.get('audioplayer.onPlayProgress');
		const onAudio = h.callbacks.get('audioplayer.onAudioData');
		const first = lines[firstIdx];
		onProgress(902, first.time / 1000);
		onAudio({ pts: first.time, data: new Int16Array(48 * first.duration * 2).buffer });
		for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
		abort.abort();
		const lastYrc = updates[updates.length - 1].yrc.lyric.split('\n');
		return lastYrc[secondIdx].match(/^\[(\d+),(\d+)\]/);
	};

	// Normal chorus (3500ms, vocal 3200ms) -> pre-interlude chorus (25000ms)
	const fwd = await makeChorusTest([
		{ time: 10000, duration: 3500, originalLyric: text },
		{ time: 50000, duration: 25000, originalLyric: text },
	], 0, 1);
	assert.ok(fwd);
	assert.ok(Number(fwd[2]) <= 4000, `expected normal->pre-interlude duration <= 4000ms, got ${fwd[2]}ms`);
	assert.ok(Number(fwd[2]) >= 2800, `expected normal->pre-interlude duration >= 2800ms, got ${fwd[2]}ms`);

	// Pre-interlude chorus (25000ms, vocal 3200ms) -> post-interlude chorus (3500ms)
	const bwd = await makeChorusTest([
		{ time: 50000, duration: 25000, originalLyric: text },
		{ time: 90000, duration: 3500, originalLyric: text },
	], 0, 1);
	assert.ok(bwd);
	assert.ok(Number(bwd[2]) >= 2800, `expected pre-interlude->post-interlude duration >= 2800ms, got ${bwd[2]}ms`);
	assert.ok(Number(bwd[2]) <= 3500, `expected pre-interlude->post-interlude duration <= 3500ms, got ${bwd[2]}ms`);
});

test('alignLyrics skips inference when official YRC, AMLL TTML DB, or dynamicLyric already exists', async () => {
	let fetchCalls = 0;
	const h = createHarness({
		playing: { trackFileType: 'online', resourceTrackId: 990 },
		fetchImpl: async () => { fetchCalls += 1; return { ok: true, status: 200, async json() { return []; } }; },
	});
	const abort = new AbortController();

	// 1. Official YRC in rawLyrics -> skip
	const r1 = await h.api.alignLyrics({
		songId: '990',
		lines: [{ time: 1000, duration: 2000, originalLyric: '你好' }],
		rawLyrics: { yrc: { lyric: '[1000,2000](1000,1000,0)你(2000,1000,0)好' } },
		signal: abort.signal,
	});
	assert.equal(r1, null);

	// 2. AMLL TTML DB source -> skip
	const r2 = await h.api.alignLyrics({
		songId: '990',
		lines: [{ time: 1000, duration: 2000, originalLyric: '你好' }],
		rawLyrics: { source: { name: 'AMLL TTML DB' } },
		signal: abort.signal,
	});
	assert.equal(r2, null);

	// 3. Lines already carry dynamicLyric -> skip
	const r3 = await h.api.alignLyrics({
		songId: '990',
		lines: [{
			time: 1000,
			duration: 2000,
			originalLyric: '你好',
			dynamicLyric: [{ time: 1000, duration: 1000, word: '你' }, { time: 2000, duration: 1000, word: '好' }],
		}],
		signal: abort.signal,
	});
	assert.equal(r3, null);
	assert.equal(fetchCalls, 0);
	assert.equal(h.callbacks.size, 0, 'must not attach AudioData watcher when skipped');

	// 4. notifyExternalWordLyrics blocks _fromIntercept inference
	h.api.notifyExternalWordLyrics('990', 'AMLL TTML DB');
	const r4 = await h.api.alignLyrics({
		songId: '990',
		lines: [{ time: 1000, duration: 2000, originalLyric: '你好' }],
		_fromIntercept: true,
		signal: abort.signal,
	});
	assert.equal(r4, null);
	assert.equal(fetchCalls, 0);
	abort.abort();
});

test('AMLL TTML parser and API interception prioritize Official > AMLL > LyricAligner', async () => {
	const ttml = `<tt><body><div>
		<p begin="00:01.000" end="00:04.000">
			<span begin="00:01.000" end="00:01.500">故</span><span begin="00:01.500" end="00:02.000">事&amp;A</span>
			<span ttm:role="x-bg"><span begin="00:02.000" end="00:02.500">和声</span></span>
			<span ttm:role="x-translation" xml:lang="zh-Hans">Story</span>
			<span ttm:role="x-roman">gu shi</span>
		</p>
		<p begin="00:05.000" end="00:07.000">
			<span begin="00:05.000" end="00:05.500">Hello</span> <span begin="00:05.500" end="00:06.200">world</span>
		</p>
	</div></body></tt>`;

	const makeHarness = (origFetch) => {
		const storage = Object.create({
			getItem(k) { return this[k] ?? null; },
			setItem(k, v) { this[k] = v; },
			removeItem(k) { delete this[k]; },
		});
		storage['hubertfa-lyrics-intercept-api'] = 'true';
		storage['hubertfa-lyrics-amll-enabled'] = 'true';
		storage['hubertfa-lyrics-auto-best-lyrics'] = 'false';
		const windowObj = {
			fetch: origFetch,
			setTimeout() { return 0; },
			clearTimeout() {},
		};
		const store = { getState: () => ({ playing: { trackFileType: 'online', resourceTrackId: 777 } }), subscribe() {} };
		const channel = {
			call() {},
			registerCall: Object.assign(() => {}, {
				__rnpMultiplexer: { addListener() {}, removeListener() {} },
			}),
		};
		vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'), {
			window: windowObj,
			channel,
			localStorage: storage,
			console,
			Blob,
			Event,
			AbortController,
			Response,
			Headers,
			performance: { now: () => 0 },
			document: {
				dispatchEvent() {},
				getElementById: () => ({
					_reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } },
				}),
			},
			betterncm: { fs: { readFileText: () => '' } },
			fetch: origFetch,
		});
		return { windowObj, api: windowObj.rnpLyricAlignerBridge };
	};

	const lyricUrl = 'https://music.163.com/api/song/lyric/v1?id=777';
	const officialYrc = '[1000,1000](1000,1000,0)官方逐字';
	let amllFetches = 0;

	// 1. Official YRC present -> never calls AMLL
	const h1 = makeHarness(async (url) => {
		if (String(url).includes('.ttml')) {
			amllFetches += 1;
			return new Response(ttml, { status: 200 });
		}
		return new Response(JSON.stringify({
			lrc: { lyric: '[00:01.00]官方逐字' },
			yrc: { lyric: officialYrc },
		}), { status: 200, headers: { 'content-type': 'application/json' } });
	});
	const parsed = h1.api.parseTtmlToYrcPayload(ttml);
	assert.equal(parsed.source.name, 'AMLL TTML DB');
	assert.equal(parsed.yrc.lyric, '[1000,3000](1000,500,0)故(1500,500,0)事&A\n[5000,2000](5000,500,0)Hello (5500,700,0)world');
	assert.equal(parsed.tlyric.lyric, '[00:01.000]Story');
	assert.equal(parsed.romalrc.lyric, '[00:01.000]gu shi');
	const j1 = await (await h1.windowObj.fetch(lyricUrl)).json();
	assert.equal(amllFetches, 0);
	assert.equal(j1.yrc.lyric, officialYrc);

	// 2. No official YRC + AMLL hit -> injects AMLL YRC + tlyric/romalrc + source.name='AMLL TTML DB' (not apiIntercepted)
	let amllHits = 0;
	const h2 = makeHarness(async (url) => {
		if (String(url).includes('.ttml')) {
			amllHits += 1;
			return new Response(ttml, { status: 200 });
		}
		return new Response(JSON.stringify({
			lrc: { lyric: '[00:01.00]故事&A' },
		}), { status: 200, headers: { 'content-type': 'application/json' } });
	});
	const j2 = await (await h2.windowObj.fetch(lyricUrl)).json();
	assert.equal(amllHits, 1);
	assert.equal(j2.source.name, 'AMLL TTML DB');
	assert.equal(j2.source.apiIntercepted, undefined);
	assert.equal(j2.yrc.lyric, parsed.yrc.lyric);
	assert.equal(j2.tlyric.lyric, '[00:01.000]Story');
	assert.equal(j2.romalrc.lyric, '[00:01.000]gu shi');

	// 3. No official YRC + AMLL 404 -> caches 404 and falls back to LyricAligner(音素)
	let missCalls = 0;
	const h3 = makeHarness(async (url) => {
		if (String(url).includes('.ttml')) {
			missCalls += 1;
			return new Response('', { status: 404 });
		}
		return new Response(JSON.stringify({
			lrc: { lyric: '[00:01.00]你好世界\n[00:05.00]再见' },
		}), { status: 200, headers: { 'content-type': 'application/json' } });
	});
	const j3a = await (await h3.windowObj.fetch(lyricUrl)).json();
	const j3b = await (await h3.windowObj.fetch(lyricUrl)).json();
	assert.equal(missCalls, 1, '404 must be cached to skip repeat AMLL requests');
	assert.equal(j3a.source.name, 'LyricAligner(音素)');
	assert.equal(j3a.source.apiIntercepted, true);
	assert.equal(j3b.source.name, 'LyricAligner(音素)');
});

test('user-configurable priority order overrides default Official > AMLL > LyricAligner', async () => {
	const ttml = `<tt><body><div><p begin="00:01.000" end="00:03.000"><span begin="00:01.000" end="00:02.000">你</span><span begin="00:02.000" end="00:03.000">好</span></p></div></body></tt>`;
	const officialYrc = '[1000,2000](1000,1000,0)官(2000,1000,0)方';
	let amllFetches = 0;

	const storage = Object.create({
		getItem(k) { return this[k] ?? null; },
		setItem(k, v) { this[k] = v; },
		removeItem(k) { delete this[k]; },
	});
	storage['hubertfa-lyrics-intercept-api'] = 'true';
	storage['hubertfa-lyrics-amll-enabled'] = 'true';
	storage['hubertfa-lyrics-auto-best-lyrics'] = 'false';
	const origFetch = async (url) => {
		if (String(url).includes('.ttml')) {
			amllFetches += 1;
			return new Response(ttml, { status: 200 });
		}
		return new Response(JSON.stringify({
			lrc: { lyric: '[00:01.00]你好\n[00:05.00]再见' },
			yrc: { lyric: officialYrc },
		}), { status: 200, headers: { 'content-type': 'application/json' } });
	};
	const windowObj = { fetch: origFetch, setTimeout() { return 0; }, clearTimeout() {} };
	const store = { getState: () => ({ playing: { trackFileType: 'online', resourceTrackId: 888 } }), subscribe() {} };
	const channel = { call() {}, registerCall: Object.assign(() => {}, { __rnpMultiplexer: { addListener() {}, removeListener() {} } }) };
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'), {
		window: windowObj,
		channel,
		localStorage: storage,
		console,
		Blob,
		Event,
		AbortController,
		Response,
		Headers,
		performance: { now: () => 0 },
		document: {
			dispatchEvent() {},
			getElementById: () => ({ _reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } } }),
		},
		betterncm: { fs: { readFileText: () => '' } },
		fetch: origFetch,
	});
	const api = windowObj.rnpLyricAlignerBridge;
	const lyricUrl = 'https://music.163.com/api/song/lyric/v1?id=888';

	assert.deepEqual([...api.getPriorityOrder()], ['official', 'amll', 'kugou', 'qq', 'aligner']);

	// 1. AMLL ahead of Official -> overrides official YRC with AMLL
	api.setPriorityOrder(['amll', 'official', 'aligner']);
	assert.deepEqual([...api.getPriorityOrder()], ['amll', 'official', 'aligner', 'kugou', 'qq']);
	const jAmll = await (await windowObj.fetch(lyricUrl)).json();
	assert.equal(amllFetches, 1);
	assert.equal(jAmll.source.name, 'AMLL TTML DB');

	// 2. LyricAligner ahead of Official & AMLL -> overrides official YRC without calling AMLL
	api.setPriorityOrder(['aligner', 'official', 'amll']);
	assert.deepEqual([...api.getPriorityOrder()], ['aligner', 'official', 'amll', 'kugou', 'qq']);
	const jAligner = await (await windowObj.fetch(lyricUrl)).json();
	assert.equal(amllFetches, 1, 'must not call AMLL when aligner wins first');
	assert.equal(jAligner.source.name, 'LyricAligner(音素)');

	// 3. Invalid / partial order normalizes safely
	api.setPriorityOrder(['amll', 'bogus']);
	assert.deepEqual([...api.getPriorityOrder()], ['amll', 'official', 'kugou', 'qq', 'aligner']);
});

test('first-use welcome modal shows once, persists welcome-seen, and supports reopen', () => {
	const storage = Object.create({
		getItem(k) { return this[k] ?? null; },
		setItem(k, v) { this[k] = v; },
		removeItem(k) { delete this[k]; },
	});
	const byId = new Map();
	const makeEl = (tag) => {
		const listeners = new Map();
		const el = {
			tagName: String(tag).toUpperCase(),
			id: '',
			textContent: '',
			children: [],
			parentNode: null,
			style: {},
			setAttribute() {},
			addEventListener(ev, fn) { listeners.set(ev, fn); },
			append(...nodes) { nodes.forEach((n) => this.appendChild(n)); },
			appendChild(node) {
				node.parentNode = this;
				this.children.push(node);
				if (node.id) byId.set(node.id, node);
				return node;
			},
			remove() {
				if (this.id) byId.delete(this.id);
				if (this.parentNode) {
					this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
					this.parentNode = null;
				}
			},
			click() { listeners.get('click')?.({ target: this }); },
		};
		return el;
	};
	const body = makeEl('body');
	const windowObj = { setTimeout() { return 0; }, clearTimeout() {} };
	const store = { getState: () => ({ playing: {} }), subscribe() {} };
	const channel = { call() {}, registerCall: Object.assign(() => {}, { __rnpMultiplexer: { addListener() {}, removeListener() {} } }) };
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'), {
		window: windowObj,
		channel,
		localStorage: storage,
		console,
		Blob,
		Event,
		AbortController,
		performance: { now: () => 0 },
		document: {
			body,
			dispatchEvent() {},
			addEventListener() {},
			removeEventListener() {},
			createElement: makeEl,
			getElementById: (id) => byId.get(id) || (id === 'root' ? { _reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } } } : null),
		},
		betterncm: { fs: { readFileText: () => '' } },
		fetch: async () => ({ ok: false }),
	});

	const api = windowObj.rnpLyricAlignerBridge;
	assert.equal(api.showWelcomeModal(false), true);
	assert.equal(body.children.length, 1);
	assert.equal(api.showWelcomeModal(false), false, 'must not duplicate open modal');

	// Find primary dismiss button ("开始使用") and click it
	const findBtn = (node, label) => {
		if (node.tagName === 'BUTTON' && node.textContent === label) return node;
		for (const c of node.children || []) {
			const hit = findBtn(c, label);
			if (hit) return hit;
		}
		return null;
	};
	const startBtn = findBtn(body.children[0], '开始使用');
	assert.ok(startBtn, 'expected 开始使用 button');
	startBtn.click();

	assert.equal(storage['hubertfa-lyrics-welcome-seen'], '1');
	assert.equal(body.children.length, 0);
	assert.equal(api.showWelcomeModal(false), false, 'must not reappear after dismissal');
	assert.equal(api.showWelcomeModal(true), true, 'force reopen from settings must work');
});

test('sendServerHeartbeat reports plugin version to /health, updates compat, and degrades cleanly offline', async () => {
	const requested = [];
	const h = createHarness({
		fetchImpl: async (url) => {
			requested.push(String(url));
			return {
				ok: true,
				json: async () => ({
					ok: true,
					serverVersion: '0.3.0',
					apiVersion: 1,
					minPluginVersion: '0.3.0',
				}),
			};
		},
	});
	const ok = await h.api.sendServerHeartbeat(true);
	assert.equal(ok, true);
	assert.equal(requested.length, 1);
	assert.ok(requested[0].includes('/health?pluginVersion='), `unexpected url: ${requested[0]}`);
	assert.ok(requested[0].includes('apiVersion=1'), `unexpected url: ${requested[0]}`);
	assert.equal(h.api.getCompatibility().compatible, true);

	// Throttled non-force call right after should skip
	const skipped = await h.api.sendServerHeartbeat(false);
	assert.equal(skipped, false);
	assert.equal(requested.length, 1);

	const hOff = createHarness({
		fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
	});
	assert.equal(await hOff.api.sendServerHeartbeat(true), false);

	const hErr = createHarness({
		fetchImpl: async () => ({ ok: false, status: 503 }),
	});
	assert.equal(await hErr.api.sendServerHeartbeat(true), false);
});

test('AMLL TTML duet downgrade merges alternating lines chronologically and preserves true overlaps separately', () => {
	const { api } = createHarness();
	const alternatingTtml = `<tt><head><metadata>
		<ttm:agent type="person" xml:id="v1"/>
		<ttm:agent type="person" xml:id="v2"/>
	</metadata></head><body><div>
		<p begin="47.267" end="51.676" ttm:agent="v2"><span begin="47.267" end="47.451">绛</span><span begin="47.451" end="47.622">唇</span><span begin="47.674" end="48.075">点</span> <span begin="49.554" end="49.746">拂</span><span begin="49.763" end="49.924">红</span><span begin="49.924" end="50.396">纱</span><span begin="50.396" end="50.706">向</span><span begin="50.706" end="50.985">御</span><span begin="50.985" end="51.263">殿</span><span begin="51.263" end="51.676">前</span></p>
		<p begin="47.267" end="51.676" ttm:agent="v1"><span begin="48.286" end="48.661">柳</span><span begin="48.661" end="48.822">眉</span><span begin="48.822" end="48.996">凝</span><span begin="48.996" end="49.388">烟</span></p>
	</div></body></tt>`;
	const alt = api.parseTtmlToYrcPayload(alternatingTtml);
	assert.equal(alt.lrc.lyric.split('\n').length, 1);
	assert.equal(alt.lrc.lyric, '[00:47.267]绛唇点 柳眉凝烟 拂红纱向御殿前');
	const altWords = parseYrcWords(alt.yrc.lyric);
	assert.equal(altWords.map((w) => w.text).join(''), '绛唇点 柳眉凝烟 拂红纱向御殿前');
	for (let i = 1; i < altWords.length; i += 1) {
		assert.ok(altWords[i].time >= altWords[i - 1].time, 'merged words must be chronological');
	}
	assert.equal(alt.amllMetaComplete, undefined, 'standard LA fields must remain downgraded without amllMetaComplete');
	assert.ok(alt.amllRaw, 'standard payload must include amllRaw dual-version field');
	assert.equal(alt.amllRaw.lrc.lyric.split('\n').length, 2, 'amllRaw must preserve separate duet lines');
	assert.equal(alt.amllRaw.amllMetaComplete, true);
	assert.deepEqual(Array.from(alt.amllRaw.duetTimes), [47267]);

	// Dual-version output preserves original duet lines, agent metadata, and multi-language translations inside amllRaw
	const rawAltTtml = `<tt><head><metadata>
		<ttm:agent type="person" xml:id="v1"/>
		<ttm:agent type="person" xml:id="v2"/>
	</metadata></head><body><div>
		<p begin="47.267" end="51.676" ttm:agent="v2"><span begin="47.267" end="47.451">绛</span><span begin="47.451" end="47.622">唇</span><span begin="47.674" end="48.075">点</span> <span begin="49.554" end="49.746">拂</span><span begin="49.763" end="49.924">红</span><span begin="49.924" end="50.396">纱</span><span begin="50.396" end="50.706">向</span><span begin="50.706" end="50.985">御</span><span begin="50.985" end="51.263">殿</span><span begin="51.263" end="51.676">前</span><span ttm:role="x-translation" xml:lang="zh-Hans">简体</span><span ttm:role="x-translation" xml:lang="ja">日本語</span></p>
		<p begin="47.267" end="51.676" ttm:agent="v1"><span begin="48.286" end="48.661">柳</span><span begin="48.661" end="48.822">眉</span><span begin="48.822" end="48.996">凝</span><span begin="48.996" end="49.388">烟</span></p>
	</div></body></tt>`;
	const dual = api.parseTtmlToYrcPayload(rawAltTtml);
	assert.equal(dual.lrc.lyric.split('\n').length, 1, 'standard view must downgrade alternating duet');
	assert.equal(dual.amllRaw.lrc.lyric.split('\n').length, 2, 'amllRaw view must preserve duet lines');
	assert.equal(dual.amllRaw.amllMetaComplete, true);
	assert.deepEqual(Array.from(dual.amllRaw.duetTimes), [47267]);
	assert.equal(JSON.stringify(dual.amllRaw.duetEntries), JSON.stringify([{ time: 47267, text: '柳眉凝烟' }]));
	assert.equal(dual.amllRaw.tlyricByLang['zh-Hans'], '[00:47.267]简体');
	assert.equal(dual.amllRaw.tlyricByLang['ja'], '[00:47.267]日本語');

	const raw = api.parseTtmlToYrcPayload(rawAltTtml, { rawOutput: true });
	assert.equal(raw.lrc.lyric.split('\n').length, 2);
	assert.equal(raw.amllMetaComplete, true);
	assert.deepEqual(Array.from(raw.duetTimes), [47267]);
	assert.equal(JSON.stringify(raw.duetEntries), JSON.stringify([{ time: 47267, text: '柳眉凝烟' }]));
	assert.equal(raw.tlyricByLang['zh-Hans'], '[00:47.267]简体');
	assert.equal(raw.tlyricByLang['ja'], '[00:47.267]日本語');

	const simultaneousTtml = `<tt><head><metadata>
		<ttm:agent type="person" xml:id="v1"/>
		<ttm:agent type="person" xml:id="v2"/>
	</metadata></head><body><div>
		<p begin="10.000" end="12.000" ttm:agent="v1"><span begin="10.500" end="11.200">甲</span><span begin="11.200" end="12.000">唱</span></p>
		<p begin="10.000" end="12.000" ttm:agent="v2"><span begin="10.000" end="11.000">乙</span><span begin="11.000" end="12.000">和</span></p>
	</div></body></tt>`;
	const sim = api.parseTtmlToYrcPayload(simultaneousTtml);
	const simLines = sim.yrc.lyric.split('\n');
	assert.equal(simLines.length, 2, 'true overlapping vocals must stay separate lines');
	const ts0 = Number(simLines[0].match(/^\[(\d+),/)[1]);
	const ts1 = Number(simLines[1].match(/^\[(\d+),/)[1]);
	assert.ok(ts1 > ts0, `expected strictly increasing line timestamps (${ts0} < ${ts1})`);
	assert.equal(parseYrcWords(simLines[0]).map((w) => w.text).join(''), '乙和');
	assert.equal(parseYrcWords(simLines[1]).map((w) => w.text).join(''), '甲唱');
});

test('pure-JS Kugou KRC and QQ QRC decrypt, parse, score, and skip local aligner on hit', async () => {
	const zlib = require('node:zlib');
	const storage = { 'hubertfa-lyrics-enabled': 'true' };
	const windowObj = {
		setTimeout: () => 0,
		clearTimeout: () => {},
		setInterval: () => 0,
		clearInterval: () => {},
	};
	const store = {
		subscribe: () => () => {},
		getState: () => ({
			playing: {
				trackFileType: 'online',
				resourceTrackId: '123456',
				curTrack: {
					id: 123456,
					name: '夜曲',
					artists: [{ name: '周杰伦' }],
					duration: 226000,
				},
			},
			playList: { list: [] },
		}),
	};
	const krcKey = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105];
	const makeKrcBase64 = (text) => {
		const deflated = zlib.deflateSync(Buffer.from(text, 'utf8'));
		const buf = Buffer.alloc(4 + deflated.length);
		buf.write('krc1', 0, 'ascii');
		for (let i = 0; i < deflated.length; i++) {
			buf[4 + i] = deflated[i] ^ krcKey[i & 15];
		}
		return buf.toString('base64');
	};

	const langJson = JSON.stringify({
		content: [
			{ type: 1, lyricContent: [['翻译一'], ['翻译二']] },
			{ type: 0, lyricContent: [['ni ', 'hao'], ['shi ', 'jie']] },
		],
	});
	const sampleKrc = [
		`[language:${Buffer.from(langJson, 'utf8').toString('base64')}]`,
		'[1000,2000]<0,500,0>你<500,1500,0>好',
		'[3500,2500]<0,1000,0>世<1000,1500,0>界',
	].join('\n');
	// Note: [language:...] comes AFTER lines in real KRC files; put lines first to match real KRC
	const realOrderKrc = [
		'[1000,2000]<0,500,0>你<500,1500,0>好',
		'[3500,2500]<0,1000,0>世<1000,1500,0>界',
		`[language:${Buffer.from(langJson, 'utf8').toString('base64')}]`,
	].join('\n');
	const krcB64 = makeKrcBase64(realOrderKrc);

	let alignerServerCalls = 0;
	let mockMode = 'kugou';
	let qqHex = '';

	const sandboxFetch = async (url, init) => {
		const u = String(url);
		if (u.startsWith('http://127.0.0.1:')) {
			if (u.includes('/api/plugin-cache/sync')) return { ok: true, json: async () => ({ ok: true }) };
			alignerServerCalls += 1;
			throw new Error('offline');
		}
		if (u.includes('lyrics.kugou.com/search')) {
			if (mockMode !== 'kugou') return { ok: true, json: async () => ({ candidates: [] }) };
			return {
				ok: true,
				json: async () => ({
					candidates: [
						{ id: '999', accesskey: 'abc', song: '夜曲 (Live)', singer: '周杰伦', duration: 226000 },
						{ id: '111', accesskey: 'xyz', song: '夜曲', singer: '周杰伦', duration: 226500 },
					],
				}),
			};
		}
		if (u.includes('lyrics.kugou.com/download')) {
			assert.ok(u.includes('id=111'), `expected studio match id=111, got ${u}`);
			return { ok: true, json: async () => ({ content: krcB64 }) };
		}
		if (u.includes('u.y.qq.com/cgi-bin/musicu.fcg')) {
			const body = JSON.parse(init?.body || '{}');
			if (body?.req?.method === 'DoSearchForQQMusicDesktop') {
				if (mockMode !== 'qq') return { ok: true, json: async () => ({ req: { data: { body: { song: { list: [] } } } } }) };
				return {
					ok: true,
					json: async () => ({
						req: {
							data: {
								body: {
									song: {
										list: [{ id: 888, mid: 'MID888', name: '夜曲', singer: [{ name: '周杰伦' }], interval: 226 }],
									},
								},
							},
						},
					}),
				};
			}
			if (body?.req?.method === 'GetPlayLyricInfo') {
				return {
					ok: true,
					json: async () => ({
						req: { data: { lyric: qqHex, trans: '', roma: '' } },
					}),
				};
			}
		}
		return { ok: false, status: 404 };
	};

	vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'), {
		window: windowObj,
		console,
		URL,
		Event,
		AbortController,
		DecompressionStream,
		TextDecoder,
		atob: (s) => Buffer.from(s, 'base64').toString('binary'),
		performance: { now: () => 0 },
		document: {
			dispatchEvent() {},
			getElementById: (id) => (id === 'root' ? { _reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } } } : null),
		},
		localStorage: {
			getItem: (k) => (Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null),
			setItem: (k, v) => { storage[k] = String(v); },
			removeItem: (k) => { delete storage[k]; },
			key: (i) => Object.keys(storage)[i] ?? null,
			get length() { return Object.keys(storage).length; },
		},
		betterncm: { fs: { readFileText: () => '' } },
		fetch: sandboxFetch,
		setTimeout,
		clearTimeout,
		setInterval: () => 1,
		clearInterval: () => {},
		legacyNativeCmder: { appendRegisterCall() {} },
	});
	const api = windowObj.rnpLyricAlignerBridge;

	// 1. Kugou KRC decrypt + parse (including [language:...] translation & romaji)
	const decryptedKrc = await api.decryptKrcBytes(Buffer.from(krcB64, 'base64'));
	assert.equal(decryptedKrc, realOrderKrc);
	const parsedKrc = api.parseKrcToYrcPayload(decryptedKrc);
	assert.equal(parsedKrc.source.name, '酷狗 KRC');
	assert.equal(parsedKrc.yrc.lyric, '[1000,2000](1000,500,0)你(1500,1500,0)好\n[3500,2500](3500,1000,0)世(4500,1500,0)界');
	assert.equal(parsedKrc.tlyric.lyric, '[00:01.000]翻译一\n[00:03.500]翻译二');
	assert.equal(parsedKrc.romalrc.lyric, '[00:01.000]ni hao\n[00:03.500]shi jie');

	// Verify incomplete ordering fails gracefully
	assert.equal(api.parseKrcToYrcPayload(sampleKrc).tlyric, undefined);

	// 2. QQ QRC 3DES round-trip + XML unescape + parse
	const sampleQrcXml = '<QrcInfos><LyricInfo LyricCount="1"><Lyric_1 LyricType="1" LyricContent="[1000,2000]你(1000,500)好(1500,1500)&#10;[3500,2500]A&amp;B(3500,1000)！(4500,1500)"/></LyricInfo></QrcInfos>';
	const qrcDeflated = zlib.deflateSync(Buffer.from(sampleQrcXml, 'utf8'));
	const paddedLen = Math.ceil(qrcDeflated.length / 8) * 8;
	const padded = new Uint8Array(paddedLen);
	padded.set(qrcDeflated);
	const qrcEnc = api.des3QrcTransform(padded, false);
	qqHex = api.bytesToHex(qrcEnc);

	const decryptedQrc = await api.decryptQrcHex(qqHex);
	assert.ok(decryptedQrc.includes('LyricContent='), 'decrypted QRC must contain XML LyricContent');
	const parsedQrc = api.parseQrcToYrcPayload(decryptedQrc);
	assert.equal(parsedQrc.source.name, 'QQ QRC');
	assert.equal(parsedQrc.yrc.lyric, '[1000,2000](1000,500,0)你(1500,1500,0)好\n[3500,2500](3500,1000,0)A&B(4500,1500,0)！');

	// 3. Candidate scoring rejects huge duration drift and prefers studio over Live
	assert.equal(
		api.scoreExternalTrackCandidate({ title: '夜曲', artists: ['周杰伦'], durationMs: 226000 }, { title: '夜曲', artist: '周杰伦', durationMs: 260000 }),
		0,
	);
	assert.ok(
		api.scoreExternalTrackCandidate({ title: '夜曲', artists: ['周杰伦'], durationMs: 226000 }, { title: '夜曲', artist: '周杰伦', durationMs: 226500 })
		> api.scoreExternalTrackCandidate({ title: '夜曲', artists: ['周杰伦'], durationMs: 226000 }, { title: '夜曲 (Live)', artist: '周杰伦', durationMs: 226000 }),
	);

	// 4. alignLyrics hits Kugou KRC first and skips local aligner / phoneme prediction
	mockMode = 'kugou';
	const updatesKg = [];
	const resKg = await api.alignLyrics({
		songId: '123456',
		lines: [{ time: 1000, duration: 2000, originalLyric: '你好' }],
		onUpdate: (u) => updatesKg.push(u),
	});
	assert.equal(resKg.source.name, '酷狗 KRC');
	assert.equal(updatesKg.length, 1);
	assert.equal(alignerServerCalls, 0, 'must skip local server when Kugou KRC hits');

	// 5. Clear cache, switch mock to QQ QRC -> hits QQ QRC
	api.clearCache();
	mockMode = 'qq';
	const updatesQq = [];
	const resQq = await api.alignLyrics({
		songId: '123456',
		lines: [{ time: 1000, duration: 2000, originalLyric: '你好' }],
		onUpdate: (u) => updatesQq.push(u),
	});
	assert.equal(resQq.source.name, 'QQ QRC');
	assert.equal(updatesQq.length, 1);
	assert.equal(alignerServerCalls, 0, 'must skip local server when QQ QRC hits');
});

test('lyric source availability probes handle ok, warn, off, disabled, and aggregate all 5 sources', async () => {
	const storage = Object.create(null);
	const makeApi = (fetchImpl) => {
		const windowObj = { fetch: fetchImpl, setTimeout, clearTimeout };
		const store = { getState: () => ({ playing: {} }), subscribe() {} };
		const channel = {
			call() {},
			registerCall: Object.assign(() => {}, { __rnpMultiplexer: { addListener() {}, removeListener() {} } }),
		};
		vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'), {
			window: windowObj,
			channel,
			console,
			Blob,
			Event,
			AbortController,
			Response,
			Headers,
			URL,
			performance: { now: () => 0 },
			document: {
				dispatchEvent() {},
				getElementById: (id) => (id === 'root' ? { _reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } } } : null),
			},
			localStorage: {
				getItem: (k) => (Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null),
				setItem: (k, v) => { storage[k] = String(v); },
				removeItem: (k) => { delete storage[k]; },
				key: (i) => Object.keys(storage)[i] ?? null,
				get length() { return Object.keys(storage).length; },
			},
			betterncm: { fs: { readFileText: () => '' } },
			fetch: fetchImpl,
			setTimeout,
			clearTimeout,
			setInterval: () => 1,
			clearInterval: () => {},
			legacyNativeCmder: { appendRegisterCall() {} },
		});
		return windowObj.rnpLyricAlignerBridge;
	};

	const okFetch = async (url, init = {}) => {
		const u = String(url);
		if (u.includes('.ttml')) {
			if (init.method === 'HEAD') return new Response('', { status: 405 });
			return new Response('', { status: 404 });
		}
		if (u.includes('lyrics.kugou.com/search')) {
			return new Response(JSON.stringify({ candidates: [{ id: '1' }] }), { status: 200 });
		}
		if (u.includes('u.y.qq.com/cgi-bin/musicu.fcg')) {
			return new Response(JSON.stringify({ code: 0, req: { data: { body: { song: { list: [{ id: 1 }] } } } } }), { status: 200 });
		}
		if (u.includes('/health')) {
			return new Response(JSON.stringify({
				ok: true,
				serverVersion: '0.3.0',
				apiVersion: 1,
				alignVersion: '2',
			}), { status: 200 });
		}
		return new Response('', { status: 500 });
	};

	const failFetch = async () => new Response('', { status: 500 });

	const apiOk = makeApi(okFetch);
	const offRes = await apiOk.checkLyricSourceAvailability('official');
	assert.equal(offRes.status, 'ok');
	assert.equal(offRes.label, '内置可用');

	const amllOk = await apiOk.checkLyricSourceAvailability('amll');
	assert.equal(amllOk.status, 'ok');
	assert.match(amllOk.label, /^可用 · \d+ms$/);

	const kgOk = await apiOk.checkLyricSourceAvailability('kugou');
	assert.equal(kgOk.status, 'ok');
	assert.match(kgOk.label, /^可用 · \d+ms$/);

	const qqOk = await apiOk.checkLyricSourceAvailability('qq');
	assert.equal(qqOk.status, 'ok');
	assert.match(qqOk.label, /^可用 · \d+ms$/);

	const alignOk = await apiOk.checkLyricSourceAvailability('aligner');
	assert.equal(alignOk.status, 'ok');
	assert.match(alignOk.label, /^模型可用 · \d+ms$/);

	const allOk = await apiOk.checkAllLyricSourcesAvailability();
	assert.deepEqual(Object.keys(allOk).sort(), ['aligner', 'amll', 'kugou', 'official', 'qq']);
	for (const k of ['official', 'amll', 'kugou', 'qq', 'aligner']) {
		assert.equal(allOk[k].status, 'ok', `${k} should be ok`);
	}

	// Failure states
	const amllFail = await apiOk.checkLyricSourceAvailability('amll', { fetchImpl: failFetch });
	assert.equal(amllFail.status, 'off');
	const kgFail = await apiOk.checkLyricSourceAvailability('kugou', { fetchImpl: failFetch });
	assert.equal(kgFail.status, 'off');
	const qqFail = await apiOk.checkLyricSourceAvailability('qq', { fetchImpl: failFetch });
	assert.equal(qqFail.status, 'off');
	const alignFail = await apiOk.checkLyricSourceAvailability('aligner', { fetchImpl: failFetch });
	assert.equal(alignFail.status, 'warn');
	assert.equal(alignFail.label, '仅音素（未连服务）');

	// Disabled states
	storage['hubertfa-lyrics-amll-enabled'] = 'false';
	storage['hubertfa-lyrics-cross-platform-enabled'] = 'false';
	storage['hubertfa-lyrics-enabled'] = 'false';
	assert.equal((await apiOk.checkLyricSourceAvailability('amll')).status, 'disabled');
	assert.equal((await apiOk.checkLyricSourceAvailability('kugou')).status, 'disabled');
	assert.equal((await apiOk.checkLyricSourceAvailability('qq')).status, 'disabled');
	assert.equal((await apiOk.checkLyricSourceAvailability('aligner')).status, 'disabled');
});

test('API interception and alignLyrics attach dual-version amllRaw alongside downgraded standard fields', async () => {
	const duetTtml = `<tt><head><metadata>
		<ttm:agent type="person" xml:id="v1"/>
		<ttm:agent type="person" xml:id="v2"/>
	</metadata></head><body><div>
		<p begin="47.267" end="51.676" ttm:agent="v2"><span begin="47.267" end="47.451">绛</span><span begin="47.451" end="47.622">唇</span> <span begin="49.554" end="49.746">红</span><span begin="49.763" end="49.924">纱</span><span ttm:role="x-translation" xml:lang="zh-Hans">简体</span><span ttm:role="x-translation" xml:lang="ja">日本語</span></p>
		<p begin="47.267" end="51.676" ttm:agent="v1"><span begin="48.286" end="48.661">柳</span><span begin="48.661" end="48.822">眉</span></p>
	</div></body></tt>`;
	const storage = Object.create(null);
	storage['hubertfa-lyrics-intercept-api'] = 'true';
	storage['hubertfa-lyrics-amll-enabled'] = 'true';
	storage['hubertfa-lyrics-auto-best-lyrics'] = 'false';
	let amllFetches = 0;
	const origFetch = async (url) => {
		if (String(url).includes('.ttml')) {
			amllFetches += 1;
			return new Response(duetTtml, { status: 200 });
		}
		return new Response(JSON.stringify({
			lrc: { lyric: '[00:47.267]绛唇' },
			yrc: { lyric: '[47267,1000](47267,500,0)官(47767,500,0)方' },
		}), { status: 200, headers: { 'content-type': 'application/json' } });
	};
	const windowObj = { fetch: origFetch, setTimeout, clearTimeout };
	const store = { getState: () => ({ playing: { trackFileType: 'online', resourceTrackId: 555 } }), subscribe() {} };
	const channel = {
		call() {},
		registerCall: Object.assign(() => {}, { __rnpMultiplexer: { addListener() {}, removeListener() {} } }),
	};
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'), {
		window: windowObj,
		channel,
		console,
		Blob,
		Event,
		AbortController,
		Response,
		Headers,
		URL,
		DecompressionStream,
		TextDecoder,
		TextEncoder,
		atob,
		btoa,
		performance: { now: () => 0 },
		document: {
			dispatchEvent() {},
			getElementById: (id) => (id === 'root' ? { _reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } } } : null),
		},
		localStorage: {
			getItem: (k) => (Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null),
			setItem: (k, v) => { storage[k] = String(v); },
			removeItem: (k) => { delete storage[k]; },
			key: (i) => Object.keys(storage)[i] ?? null,
			get length() { return Object.keys(storage).length; },
		},
		betterncm: { fs: { readFileText: () => '' } },
		fetch: origFetch,
		setTimeout,
		clearTimeout,
		setInterval: () => 1,
		clearInterval: () => {},
		legacyNativeCmder: { appendRegisterCall() {} },
	});
	const api = windowObj.rnpLyricAlignerBridge;
	api.setPriorityOrder(['amll', 'official', 'kugou', 'qq', 'aligner']);

	// 1. Intercepted API response carries downgraded standard yrc + lossless amllRaw
	const intercepted = await (await windowObj.fetch('https://music.163.com/api/song/lyric/v1?id=555')).json();
	assert.equal(amllFetches, 1);
	assert.equal(intercepted.source.name, 'AMLL TTML DB');
	assert.equal(intercepted.yrc.lyric.split('\n').length, 1, 'standard API yrc must be downgraded');
	assert.equal(intercepted.amllMetaComplete, undefined);
	assert.ok(intercepted.amllRaw, 'API response must attach amllRaw');
	assert.equal(intercepted.amllRaw.yrc.lyric.split('\n').length, 2, 'amllRaw must keep separate duet lines');
	assert.equal(intercepted.amllRaw.amllMetaComplete, true);
	assert.deepEqual(Array.from(intercepted.amllRaw.duetTimes), [47267]);
	assert.equal(intercepted.amllRaw.tlyricByLang['ja'], '[00:47.267]日本語');

	// 2. alignLyrics resolves AMLL before official YRC and emits amllRaw via onUpdate (reusing cache)
	const updates = [];
	const res = await api.alignLyrics({
		songId: '555',
		lines: [{ time: 47267, duration: 1000, originalLyric: '绛唇', dynamicLyric: [{ time: 47267, duration: 500, word: '官' }, { time: 47767, duration: 500, word: '方' }] }],
		rawLyrics: {
			lrc: { lyric: '[00:47.267]绛唇' },
			yrc: { lyric: '[47267,1000](47267,500,0)官(47767,500,0)方' },
		},
		onUpdate: (u) => updates.push(u),
	});
	assert.equal(amllFetches, 1, 'alignLyrics must reuse AMLL cache');
	assert.equal(updates.length, 1);
	assert.equal(res.source.name, 'AMLL TTML DB');
	assert.equal(res.yrc.lyric.split('\n').length, 1);
	assert.ok(res.amllRaw);
	assert.equal(res.amllRaw.yrc.lyric.split('\n').length, 2);
	assert.equal(res.amllRaw.tlyricByLang['zh-Hans'], '[00:47.267]简体');
});

test('QQ QRC decrypts real QQ Music ciphertext block and resolves NCM 3.1.x curPlaying metadata', async () => {
	const zlib = require('node:zlib');
	const sampleQrcXml = '<QrcInfos><LyricInfo LyricCount="1"><Lyric_1 LyricType="1" LyricContent="[1000,2000]晴(1000,500)天(1500,1500)"/></LyricInfo></QrcInfos>';
	const qrcDeflated = zlib.deflateSync(Buffer.from(sampleQrcXml, 'utf8'));
	const padded = new Uint8Array(Math.ceil(qrcDeflated.length / 8) * 8);
	padded.set(qrcDeflated);

	let qqHex = '';
	const storage = Object.create(null);
	storage['hubertfa-lyrics-amll-enabled'] = 'false';
	const sandboxFetch = async (url, opts) => {
		const u = String(url);
		if (u.includes('u.y.qq.com/cgi-bin/musicu.fcg')) {
			const body = JSON.parse(opts.body);
			if (body?.req?.method === 'DoSearchForQQMusicDesktop') {
				assert.equal(body.req.param.query, '晴天 周杰伦');
				return new Response(JSON.stringify({
					code: 0,
					req: { data: { body: { song: { list: [{ id: 97773, mid: '0039MnYb0qxYhV', name: '晴天', singer: [{ name: '周杰伦' }], interval: 269 }] } } } },
				}), { status: 200 });
			}
			return new Response(JSON.stringify({ code: 0, req: { data: { lyric: qqHex } } }), { status: 200 });
		}
		return new Response('', { status: 404 });
	};
	const windowObj = { fetch: sandboxFetch, setTimeout, clearTimeout };
	const store = {
		getState: () => ({
			playing: {
				trackFileType: 'online',
				resourceTrackId: 186016,
				duration: 269,
				curPlaying: {
					track: {
						id: 186016,
						name: '晴天',
						artists: [{ name: '周杰伦' }],
					},
				},
			},
		}),
		subscribe() {},
	};
	const channel = {
		call() {},
		registerCall: Object.assign(() => {}, { __rnpMultiplexer: { addListener() {}, removeListener() {} } }),
	};
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'), {
		window: windowObj,
		channel,
		console,
		Blob,
		Event,
		AbortController,
		Response,
		Headers,
		URL,
		DecompressionStream,
		TextDecoder,
		TextEncoder,
		atob,
		btoa,
		performance: { now: () => 0 },
		document: {
			dispatchEvent() {},
			getElementById: (id) => (id === 'root' ? { _reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } } } : null),
		},
		localStorage: {
			getItem: (k) => (Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null),
			setItem: (k, v) => { storage[k] = String(v); },
			removeItem: (k) => { delete storage[k]; },
			key: (i) => Object.keys(storage)[i] ?? null,
			get length() { return Object.keys(storage).length; },
		},
		betterncm: { fs: { readFileText: () => '' } },
		fetch: sandboxFetch,
		setTimeout,
		clearTimeout,
		setInterval: () => 1,
		clearInterval: () => {},
		legacyNativeCmder: { appendRegisterCall() {} },
	});
	const api = windowObj.rnpLyricAlignerBridge;

	// 1. Real QQ Music QRC ciphertext block vector from 《晴天》 must decrypt to zlib stream header 789c4d9a5baf56d7
	const realBlk = Buffer.from('E5D94A70C91F7022', 'hex');
	const decBlk = api.des3QrcTransform(realBlk, true);
	assert.equal(api.bytesToHex(decBlk).toLowerCase(), '789c4d9a5baf56d7');

	// 1b. Literal '(' inside QRC/KRC word token (e.g. "((1440,160)") must be escaped as full-width '（' in YRC while preserved as '(' in LRC
	const parenQrc = api.parseQrcToYrcPayload('[0,2250]((1440,160)Jay(1600,160))(2080,160)');
	assert.equal(parenQrc.yrc.lyric, '[0,2250](1440,160,0)（(1600,160,0)Jay(2080,160,0))');
	assert.equal(parenQrc.lrc.lyric, '[00:00.000](Jay)');
	const liblyricTokens = [...parenQrc.yrc.lyric.slice(parenQrc.yrc.lyric.indexOf(']') + 1).matchAll(/\((\d+),(\d+),(\d+)\)([^(]*)/g)];
	assert.equal(liblyricTokens.length, 3);
	assert.equal(liblyricTokens.map((m) => m[4]).join(''), '（Jay)');

	const parenKrc = api.parseKrcToYrcPayload('[0,2000]<0,500,0>(<500,500,0>Jay<1000,500,0>)');
	assert.equal(parenKrc.yrc.lyric, '[0,2000](0,500,0)（(500,500,0)Jay(1000,500,0))');
	assert.equal(parenKrc.lrc.lyric, '[00:00.000](Jay)');
	const krcTokens = [...parenKrc.yrc.lyric.slice(parenKrc.yrc.lyric.indexOf(']') + 1).matchAll(/\((\d+),(\d+),(\d+)\)([^(]*)/g)];
	assert.equal(krcTokens.length, 3);
	assert.equal(krcTokens.map((m) => m[4]).join(''), '（Jay)');

	// 2. alignLyrics resolves NCM 3.1.x curPlaying.track + seconds duration and hits QQ QRC
	qqHex = api.bytesToHex(api.des3QrcTransform(padded, false));
	api.setPriorityOrder(['qq', 'official', 'amll', 'kugou', 'aligner']);
	const updates = [];
	const res = await api.alignLyrics({
		songId: '186016',
		lines: [{ time: 1000, duration: 2000, originalLyric: '晴天' }],
		onUpdate: (u) => updates.push(u),
	});
	assert.equal(res.source.name, 'QQ QRC');
	assert.equal(updates.length, 1);
	assert.equal(res.yrc.lyric, '[1000,2000](1000,500,0)晴(1500,1500,0)天');
});

test('auto-best-lyrics selects preferred high-confidence source across official, AMLL, QQ, and Kugou', async () => {
	const zlib = require('node:zlib');
	const fullYrc = [
		'[1000,1000](1000,500,0)第(1500,500,0)一',
		'[2000,1000](2000,500,0)第(2500,500,0)二',
		'[3000,1000](3000,500,0)第(3500,500,0)三',
	].join('\n');
	const qrcXml = '<QrcInfos><LyricInfo LyricCount="1"><Lyric_1 LyricType="1" LyricContent="[1000,1000]第(1000,500)一(1500,500)\n[2000,1000]第(2000,500)二(2500,500)\n[3000,1000]第(3000,500)三(3500,500)"/></LyricInfo></QrcInfos>';
	const qrcDeflated = zlib.deflateSync(Buffer.from(qrcXml, 'utf8'));
	const qrcPadded = new Uint8Array(Math.ceil(qrcDeflated.length / 8) * 8);
	qrcPadded.set(qrcDeflated);

	const storage = Object.create(null);
	storage['hubertfa-lyrics-auto-best-lyrics'] = 'true';
	storage['hubertfa-lyrics-best-match-priority'] = 'qq';
	storage['hubertfa-lyrics-amll-enabled'] = 'false';

	let qqHex = '';
	const sandboxFetch = async (url, opts) => {
		const u = String(url);
		if (u.includes('u.y.qq.com/cgi-bin/musicu.fcg')) {
			const body = JSON.parse(opts.body);
			if (body?.req?.method === 'DoSearchForQQMusicDesktop') {
				return new Response(JSON.stringify({
					code: 0,
					req: { data: { body: { song: { list: [{ id: 97773, mid: '0039MnYb0qxYhV', name: '晴天', singer: [{ name: '周杰伦' }], interval: 269 }] } } } },
				}), { status: 200 });
			}
			return new Response(JSON.stringify({ code: 0, req: { data: { lyric: qqHex } } }), { status: 200 });
		}
		return new Response('', { status: 404 });
	};
	const windowObj = { fetch: sandboxFetch, setTimeout, clearTimeout };
	const store = {
		getState: () => ({
			playing: {
				trackFileType: 'online',
				resourceTrackId: 186016,
				duration: 269,
				curPlaying: { track: { id: 186016, name: '晴天', artists: [{ name: '周杰伦' }] } },
			},
		}),
		subscribe() {},
	};
	const channel = {
		call() {},
		registerCall: Object.assign(() => {}, { __rnpMultiplexer: { addListener() {}, removeListener() {} } }),
	};
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'), {
		window: windowObj,
		channel,
		console,
		Blob,
		Event,
		AbortController,
		Response,
		Headers,
		URL,
		DecompressionStream,
		TextDecoder,
		TextEncoder,
		atob,
		btoa,
		performance: { now: () => 0 },
		document: {
			dispatchEvent() {},
			getElementById: (id) => (id === 'root' ? { _reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } } } : null),
		},
		localStorage: {
			getItem: (k) => (Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null),
			setItem: (k, v) => { storage[k] = String(v); },
			removeItem: (k) => { delete storage[k]; },
			key: (i) => Object.keys(storage)[i] ?? null,
			get length() { return Object.keys(storage).length; },
		},
		betterncm: { fs: { readFileText: () => '' } },
		fetch: sandboxFetch,
		setTimeout,
		clearTimeout,
		setInterval: () => 1,
		clearInterval: () => {},
		legacyNativeCmder: { appendRegisterCall() {} },
	});
	const api = windowObj.rnpLyricAlignerBridge;
	assert.equal(api.isAutoBestEnabled(), true);
	assert.equal(api.getBestMatchPriority(), 'qq');
	// Confirm default is ON when setting is unset
	const prevAutoBest = storage['hubertfa-lyrics-auto-best-lyrics'];
	delete storage['hubertfa-lyrics-auto-best-lyrics'];
	assert.equal(api.isAutoBestEnabled(), true, 'auto-best-lyrics must default to ON');
	storage['hubertfa-lyrics-auto-best-lyrics'] = prevAutoBest;

	// 1. Multiple high-confidence candidates -> picks preferredSource
	const multi = [
		{ sourceKey: 'official', payload: { yrc: { lyric: fullYrc } }, matchScore: 100 },
		{ sourceKey: 'amll', payload: { yrc: { lyric: fullYrc }, amllRaw: { duetEntries: [{ time: 1000, text: 'a' }] } }, matchScore: 100 },
		{ sourceKey: 'qq', payload: { yrc: { lyric: fullYrc } }, matchScore: 95 },
		{ sourceKey: 'kugou', payload: { yrc: { lyric: fullYrc } }, matchScore: 92 },
	];
	assert.equal(api.selectBestWordLyricCandidate(multi, { preferredSource: 'qq' }).sourceKey, 'qq');
	assert.equal(api.selectBestWordLyricCandidate(multi, { preferredSource: 'amll' }).sourceKey, 'amll');

	// 2. Low-confidence preferredSource loses to high-confidence alternative
	const mixed = [
		{ sourceKey: 'qq', payload: { yrc: { lyric: fullYrc } }, matchScore: 55 },
		{ sourceKey: 'kugou', payload: { yrc: { lyric: fullYrc } }, matchScore: 95 },
	];
	assert.equal(api.selectBestWordLyricCandidate(mixed, { preferredSource: 'qq' }).sourceKey, 'kugou');

	// 3. Rejects stub/non-word-timed when full high-confidence source exists
	const withStub = [
		{ sourceKey: 'qq', payload: { yrc: { lyric: '[1000,500](1000,500,0)短' } }, matchScore: 100 },
		{ sourceKey: 'official', payload: { yrc: { lyric: '[00:01.00]纯逐行无逐字' } }, matchScore: 100 },
		{ sourceKey: 'kugou', payload: { yrc: { lyric: fullYrc } }, matchScore: 90 },
	];
	assert.equal(api.selectBestWordLyricCandidate(withStub, { preferredSource: 'qq' }).sourceKey, 'kugou');

	// 4. alignLyrics with auto-best-lyrics=true overrides official YRC with high-confidence QQ QRC
	qqHex = api.bytesToHex(api.des3QrcTransform(qrcPadded, false));
	const updates = [];
	const res = await api.alignLyrics({
		songId: '186016',
		lines: [{ time: 1000, duration: 1000, originalLyric: '第一', dynamicLyric: [{ time: 1000, duration: 500, word: '第' }, { time: 1500, duration: 500, word: '一' }] }],
		rawLyrics: { lrc: { lyric: '[00:01.00]第一' }, yrc: { lyric: fullYrc } },
		onUpdate: (u) => updates.push(u),
	});
	assert.equal(res.source.name, 'QQ QRC');
	assert.equal(updates.length, 1);
});

test('universal mode injectYrcIntoApiResponse handles colon fractional LRC, [offset], exact lineStart, and JSON credits', () => {
	const h = createHarness();
	const url = 'https://music.163.com/api/song/lyric/v1?id=123456';

	// 1. Colon fractional timestamps [mm:ss:xx] + exact LRC lineStart anchoring (no +80ms drift)
	const colonRes = h.api.injectYrcIntoApiResponse(url, {
		lrc: { lyric: '{"t":0,"c":[{"tx":"作词: "},{"tx":"测试"}]}\n[00:01:50]第一句歌词\n[00:04:20]第二句歌词' },
	});
	assert.equal(colonRes.modified, true);
	const rows = colonRes.data.yrc.lyric.split('\n');
	assert.equal(rows[0], '{"t":0,"c":[{"tx":"作词: "},{"tx":"测试"}]}', 'JSON credit line must be preserved');
	assert.match(rows[1], /^\[1500,\d+\]/, 'line 1 header must anchor to 1500ms');
	assert.match(rows[2], /^\[4200,\d+\]/, 'line 2 header must anchor to 4200ms');

	// 2. [offset:500] shifts timestamps earlier by 500ms
	const offsetRes = h.api.injectYrcIntoApiResponse(url, {
		lrc: { lyric: '[offset:500]\n[00:02.00]第一句\n[00:05.00]第二句' },
	});
	assert.equal(offsetRes.modified, true);
	const offRows = offsetRes.data.yrc.lyric.split('\n');
	assert.match(offRows[0], /^\[1500,\d+\]/, 'offset 500 must shift 2000ms -> 1500ms');
	assert.match(offRows[1], /^\[4500,\d+\]/, 'offset 500 must shift 5000ms -> 4500ms');

	// 3. Short empty spacer lines (<= 5000ms) must not truncate preceding line (song 3382709068 regression),
	//    while real interlude markers (> 5000ms) still bound the preceding line.
	const spacerRes = h.api.injectYrcIntoApiResponse(url, {
		lrc: {
			lyric: [
				'[00:14.238]魔法ランプのジーニーは、相当なぼっちなんだって！',
				'[00:14.989]',
				'[00:16.763]OKOK',
				'[00:20.000]间奏前',
				'[00:23.000]',
				'[00:35.000]间奏后',
			].join('\n'),
		},
	});
	assert.equal(spacerRes.modified, true);
	const spRows = spacerRes.data.yrc.lyric.split('\n');
	const spLine0 = spRows[0].match(/^\[(\d+),(\d+)\]/);
	const spLine2 = spRows[2].match(/^\[(\d+),(\d+)\]/);
	assert.ok(spLine0 && spLine2);
	assert.equal(Number(spLine0[1]), 14238);
	assert.ok(Number(spLine0[2]) >= 2200 && Number(spLine0[2]) <= 2525, `expected ~2300-2525ms, got ${spLine0[2]}ms`);
	assert.equal(Number(spLine2[1]), 20000);
	assert.ok(Number(spLine2[2]) <= 3000, `expected interlude-bounded <= 3000ms, got ${spLine2[2]}ms`);
});

test('universal mode reuses same-song v4 model cache saved under different line index/hash by timestamp', () => {
	const h = createHarness({
		initialStorage: {
			'hubertfa-lyrics-timing-v4-55555-otherhash': JSON.stringify({
				version: 'v4',
				pluginVersion: '0.3.0',
				alignVersion: '2',
				updatedAt: Date.now(),
				entries: [
					[2, [
						{ start_char: 0, end_char: 1, start_ms: 1050, end_ms: 1650 },
						{ start_char: 1, end_char: 2, start_ms: 1650, end_ms: 2300 },
						{ start_char: 2, end_char: 3, start_ms: 2300, end_ms: 3100 },
					]],
				],
			}),
		},
	});
	const res = h.api.injectYrcIntoApiResponse('https://music.163.com/api/song/lyric/v1?id=55555', {
		lrc: { lyric: '[00:01.00]第一句\n[00:05.00]第二句' },
	});
	assert.equal(res.modified, true);
	assert.match(res.data.source.name, /LyricAligner\(模型\)/);
	const words0 = parseYrcWords(res.data.yrc.lyric.split('\n')[0]);
	assert.equal(words0[0].time, 1050);
	assert.equal(words0[0].duration, 600);
});

test('plugin cache snapshot syncs localStorage entries to server and honors pendingCacheDeletes', async () => {
	const syncBodies = [];
	let pendingDeletes = null;
	const k1 = 'hubertfa-lyrics-timing-v4-11111-abc';
	const k2 = 'hubertfa-lyrics-timing-v4-22222-def';
	const h = createHarness({
		initialStorage: {
			[k1]: JSON.stringify({
				version: 'v4',
				alignVersion: '2',
				updatedAt: 1700000002000,
				songId: '11111',
				songName: '测试歌一',
				artist: '歌手A',
				mode: 'online',
				lang: 'zh',
				totalLines: 1,
				lineTexts: { 0: '你好' },
				entries: [[0, [{ start_char: 0, end_char: 1, start_ms: 1000, end_ms: 1400 }, { start_char: 1, end_char: 2, start_ms: 1400, end_ms: 1900 }]]],
			}),
			[k2]: JSON.stringify({
				version: 'v4',
				alignVersion: '2',
				updatedAt: 1700000001000,
				songId: '22222',
				songName: '测试歌二',
				artist: '歌手B',
				mode: 'online',
				lang: 'ja',
				totalLines: 1,
				lineTexts: { 0: '夢' },
				entries: [[0, [{ start_char: 0, end_char: 1, start_ms: 2000, end_ms: 2500 }]]],
			}),
		},
		fetchImpl: async (url, init = {}) => {
			const u = String(url);
			if (u.includes('/health')) {
				return {
					ok: true,
					json: async () => ({
						ok: true,
						serverVersion: '0.3.0',
						apiVersion: 1,
						minPluginVersion: '0.3.0',
						...(pendingDeletes ? { pendingCacheDeletes: pendingDeletes } : {}),
					}),
				};
			}
			if (u.includes('/api/plugin-cache/sync')) {
				syncBodies.push(JSON.parse(init.body));
				return { ok: true, json: async () => ({ ok: true }) };
			}
			return { ok: false };
		},
	});

	const snap = h.api.buildPluginCacheSnapshot();
	assert.equal(snap.length, 2);
	assert.equal(snap[0].songName, '测试歌一');
	assert.equal(snap[0].lines[0].text, '你好');
	assert.equal(snap[0].lines[0].tokens[0].text, '你');

	// First heartbeat syncs both songs from localStorage to server
	await h.api.sendServerHeartbeat(true);
	assert.equal(syncBodies.length, 1);
	assert.equal(syncBodies[0].songs.length, 2);

	// Server queues deletion of k1 -> next heartbeat deletes k1 from localStorage and acks
	pendingDeletes = { seq: 5, all: false, keys: [k1] };
	await h.api.sendServerHeartbeat(true);
	assert.equal(h.storage[k1], undefined, 'deleted key must be removed from plugin localStorage');
	assert.ok(h.storage[k2], 'unrelated key must stay');
	assert.equal(syncBodies.length, 2);
	assert.equal(syncBodies[1].ackDeleteSeq, 5);
	assert.equal(syncBodies[1].songs.length, 1);
	assert.equal(syncBodies[1].songs[0].songKey, k2);
});

test('resolveBestWordLyric early-stops on high-confidence preferred source and aborts slower fetches', async () => {
	const zlib = require('node:zlib');
	const fullOfficialYrc = [
		'[1000,1000](1000,500,0)官(1500,500,0)一',
		'[2000,1000](2000,500,0)官(2500,500,0)二',
		'[3000,1000](3000,500,0)官(3500,500,0)三',
	].join('\n');
	const qrcXml = '<QrcInfos><LyricInfo LyricCount="1"><Lyric_1 LyricType="1" LyricContent="[1000,1000]第(1000,500)一(1500,500)\n[2000,1000]第(2000,500)二(2500,500)\n[3000,1000]第(3000,500)三(3500,500)"/></LyricInfo></QrcInfos>';
	const qrcDeflated = zlib.deflateSync(Buffer.from(qrcXml, 'utf8'));
	const qrcPadded = new Uint8Array(Math.ceil(qrcDeflated.length / 8) * 8);
	qrcPadded.set(qrcDeflated);

	const storage = Object.create(null);
	storage['hubertfa-lyrics-auto-best-lyrics'] = 'true';
	storage['hubertfa-lyrics-best-match-priority'] = 'official';
	storage['hubertfa-lyrics-amll-enabled'] = 'true';
	storage['hubertfa-lyrics-cross-platform-enabled'] = 'true';

	let externalFetchCount = 0;
	let kugouAborted = false;
	let qqHex = '';
	const sandboxFetch = async (url, opts = {}) => {
		const u = String(url);
		if (u.includes('.ttml')) {
			externalFetchCount += 1;
			return new Response('', { status: 404 });
		}
		if (u.includes('lyrics.kugou.com')) {
			externalFetchCount += 1;
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => resolve(new Response(JSON.stringify({ candidates: [] }), { status: 200 })), 5000);
				opts.signal?.addEventListener('abort', () => {
					kugouAborted = true;
					clearTimeout(timer);
					const err = new Error('aborted');
					err.name = 'AbortError';
					reject(err);
				}, { once: true });
			});
		}
		if (u.includes('u.y.qq.com/cgi-bin/musicu.fcg')) {
			externalFetchCount += 1;
			const body = JSON.parse(opts.body);
			if (body?.req?.method === 'DoSearchForQQMusicDesktop') {
				return new Response(JSON.stringify({
					code: 0,
					req: { data: { body: { song: { list: [{ id: 97773, mid: '0039MnYb0qxYhV', name: '晴天', singer: [{ name: '周杰伦' }], interval: 269 }] } } } },
				}), { status: 200 });
			}
			return new Response(JSON.stringify({ code: 0, req: { data: { lyric: qqHex } } }), { status: 200 });
		}
		return new Response('', { status: 404 });
	};
	const windowObj = { fetch: sandboxFetch, setTimeout, clearTimeout };
	const store = {
		getState: () => ({
			playing: {
				trackFileType: 'online',
				resourceTrackId: 186016,
				duration: 269,
				curPlaying: { track: { id: 186016, name: '晴天', artists: [{ name: '周杰伦' }] } },
			},
		}),
		subscribe() {},
	};
	const channel = {
		call() {},
		registerCall: Object.assign(() => {}, { __rnpMultiplexer: { addListener() {}, removeListener() {} } }),
	};
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'), {
		window: windowObj,
		channel,
		console,
		Blob,
		Event,
		AbortController,
		Response,
		Headers,
		URL,
		DecompressionStream,
		TextDecoder,
		TextEncoder,
		atob,
		btoa,
		performance: { now: () => 0 },
		document: {
			dispatchEvent() {},
			getElementById: (id) => (id === 'root' ? { _reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } } } : null),
		},
		localStorage: {
			getItem: (k) => (Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null),
			setItem: (k, v) => { storage[k] = String(v); },
			removeItem: (k) => { delete storage[k]; },
			key: (i) => Object.keys(storage)[i] ?? null,
			get length() { return Object.keys(storage).length; },
		},
		betterncm: { fs: { readFileText: () => '' } },
		fetch: sandboxFetch,
		setTimeout,
		clearTimeout,
		setInterval: () => 1,
		clearInterval: () => {},
		legacyNativeCmder: { appendRegisterCall() {} },
	});
	const api = windowObj.rnpLyricAlignerBridge;
	qqHex = api.bytesToHex(api.des3QrcTransform(qrcPadded, false));

	// 1. Official preferred + high-confidence official YRC -> returns null with 0 external fetches
	const offRes = await api.alignLyrics({
		songId: '186016',
		rawLyrics: { yrc: { lyric: fullOfficialYrc } },
		lines: [{ time: 1000, duration: 1000, originalLyric: '官一' }],
	});
	assert.equal(offRes, null);
	assert.equal(externalFetchCount, 0);

	// 2. QQ preferred + high-confidence QQ QRC while Kugou hangs 5s -> resolves immediately and aborts Kugou
	storage['hubertfa-lyrics-best-match-priority'] = 'qq';
	const t0 = Date.now();
	const qqRes = await api.alignLyrics({
		songId: '186016',
		lines: [{ time: 1000, duration: 1000, originalLyric: '第一' }],
	});
	const elapsed = Date.now() - t0;
	assert.equal(qqRes.source.name, 'QQ QRC');
	assert.equal(kugouAborted, true, 'slower Kugou fetch must be aborted on preferred-source early-stop');
	assert.ok(elapsed < 500, `expected early-stop < 500ms, got ${elapsed}ms`);
});

test('custom events fire on ready, config change, cache clear, and lyrics update', async () => {
	const storage = Object.create(null);
	storage['hubertfa-lyrics-amll-enabled'] = 'false';
	storage['hubertfa-lyrics-cross-platform-enabled'] = 'false';
	const events = [];
	const doc = {
		dispatchEvent: (ev) => {
			events.push({ type: ev.type, detail: ev.detail });
		},
		getElementById: (id) => (id === 'root' ? { _reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } } } : null),
	};
	const store = {
		getState: () => ({
			playing: {
				trackFileType: 'online',
				resourceTrackId: 98765,
				duration: 180,
				curPlaying: { track: { id: 98765, name: '测试曲', artists: [{ name: '测试歌手' }] } },
			},
		}),
		subscribe() {},
	};
	const channel = {
		call() {},
		registerCall: Object.assign(() => {}, { __rnpMultiplexer: { addListener() {}, removeListener() {} } }),
	};
	const windowObj = { fetch: async () => new Response('', { status: 404 }), setTimeout, clearTimeout };
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'), {
		window: windowObj,
		channel,
		console,
		Blob,
		Event,
		CustomEvent: typeof CustomEvent === 'function' ? CustomEvent : undefined,
		AbortController,
		Response,
		Headers,
		URL,
		DecompressionStream,
		TextDecoder,
		TextEncoder,
		atob,
		btoa,
		performance: { now: () => 0 },
		document: doc,
		localStorage: {
			getItem: (k) => (Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null),
			setItem: (k, v) => { storage[k] = String(v); },
			removeItem: (k) => { delete storage[k]; },
			key: (i) => Object.keys(storage)[i] ?? null,
			get length() { return Object.keys(storage).length; },
		},
		betterncm: { fs: { readFileText: () => '' } },
		fetch: windowObj.fetch,
		setTimeout,
		clearTimeout,
		setInterval: () => 1,
		clearInterval: () => {},
		legacyNativeCmder: { appendRegisterCall() {} },
	});
	const api = windowObj.rnpLyricAlignerBridge;
	assert.deepEqual({ ...api.EVENTS }, {
		READY: 'lyricaligner:ready',
		CONFIG_CHANGED: 'lyricaligner:config-changed',
		CACHE_CLEARED: 'lyricaligner:cache-cleared',
		LYRICS_UPDATED: 'lyricaligner:lyrics-updated',
	});

	const readyEv = events.find((e) => e.type === api.EVENTS.READY);
	assert.ok(readyEv, 'lyricaligner:ready should fire on init');
	assert.equal(readyEv.detail.apiVersion, 1);
	assert.equal(readyEv.detail.config.enabled, true);

	api.setBestMatchPriority('qq');
	const cfgEv1 = events.filter((e) => e.type === api.EVENTS.CONFIG_CHANGED).pop();
	assert.equal(cfgEv1.detail.key, 'bestMatchPriority');
	assert.equal(cfgEv1.detail.value, 'qq');
	assert.equal(cfgEv1.detail.shouldReloadLyrics, true);
	assert.equal(api.getConfig().bestMatchPriority, 'qq');

	api.setPriorityOrder(['qq', 'official', 'amll', 'kugou', 'aligner']);
	const cfgEv2 = events.filter((e) => e.type === api.EVENTS.CONFIG_CHANGED).pop();
	assert.equal(cfgEv2.detail.key, 'priorityOrder');
	assert.equal(cfgEv2.detail.shouldReloadLyrics, true);

	api.clearCache();
	const clearEv = events.find((e) => e.type === api.EVENTS.CACHE_CLEARED);
	assert.ok(clearEv, 'lyricaligner:cache-cleared should fire on clearCache');
	assert.equal(clearEv.detail.scope, 'all');
	assert.equal(clearEv.detail.shouldReloadLyrics, true);

	const abortCtrl = new AbortController();
	await api.alignLyrics({
		songId: '98765',
		lines: [{ time: 1000, duration: 2000, originalLyric: '你好世界' }],
		signal: abortCtrl.signal,
	});
	abortCtrl.abort();
	const updEv = events.find((e) => e.type === api.EVENTS.LYRICS_UPDATED);
	assert.ok(updEv, 'lyricaligner:lyrics-updated should fire when alignLyrics emits');
	assert.equal(updEv.detail.songId, '98765');
	assert.ok(updEv.detail.payload?.yrc?.lyric);
});

test('AMLL mirror preference, miss-cache TTL, resolve timeout cap, and fetch signal forwarding', async () => {
	const storage = Object.create(null);
	storage['hubertfa-lyrics-intercept-api'] = 'true';
	storage['hubertfa-lyrics-auto-best-lyrics'] = 'true';
	storage['hubertfa-lyrics-best-match-priority'] = 'amll';
	storage['hubertfa-lyrics-amll-enabled'] = 'true';
	storage['hubertfa-lyrics-cross-platform-enabled'] = 'true';

	const validTtml = `<tt><body><div>
		<p begin="1.0" end="2.0"><span begin="1.0" end="1.5">你</span><span begin="1.5" end="2.0">好</span></p>
		<p begin="2.0" end="3.0"><span begin="2.0" end="2.5">世</span><span begin="2.5" end="3.0">界</span></p>
		<p begin="3.0" end="4.0"><span begin="3.0" end="3.5">啊</span><span begin="3.5" end="4.0">呀</span></p>
	</div></body></tt>`;

	let fakeNow = 1700000000000;
	const origDateNow = Date.now;
	const mirrorCalls = [];
	let ttlSongCalls = 0;
	let ttlSongReturns200 = false;
	let slowAborted = false;
	let reqSignalAborted = false;

	const sandboxFetch = async (url, opts = {}) => {
		const u = String(url);
		if (u.includes('/api/song/lyric/v1')) {
			return new Response(JSON.stringify({ lrc: { lyric: '[00:01.000]你好' } }), { status: 200 });
		}
		if (u.includes('10001.ttml')) {
			mirrorCalls.push(u);
			if (u.includes('bikonoo')) return new Response('', { status: 500 });
			return new Response(validTtml, { status: 200 });
		}
		if (u.includes('10002.ttml')) {
			mirrorCalls.push(u);
			return new Response(validTtml, { status: 200 });
		}
		if (u.includes('10003.ttml')) {
			ttlSongCalls += 1;
			return ttlSongReturns200 ? new Response(validTtml, { status: 200 }) : new Response('', { status: 404 });
		}
		if (u.includes('lyrics.kugou.com') || u.includes('u.y.qq.com') || u.includes('10004.ttml')) {
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => resolve(new Response('', { status: 404 })), 5000);
				opts.signal?.addEventListener('abort', () => {
					if (u.includes('10004.ttml')) reqSignalAborted = true;
					else slowAborted = true;
					clearTimeout(timer);
					const err = new Error('aborted');
					err.name = 'AbortError';
					reject(err);
				}, { once: true });
			});
		}
		return new Response('', { status: 404 });
	};

	const windowObj = { fetch: sandboxFetch, setTimeout, clearTimeout };
	const store = {
		getState: () => ({
			playing: {
				trackFileType: 'online',
				resourceTrackId: 10004,
				duration: 180,
				curPlaying: { track: { id: 10004, name: '慢速歌', artists: [{ name: '歌手' }] } },
			},
		}),
		subscribe() {},
	};
	const channel = {
		call() {},
		registerCall: Object.assign(() => {}, { __rnpMultiplexer: { addListener() {}, removeListener() {} } }),
	};
	const FakeDate = class extends Date {
		static now() { return fakeNow; }
	};
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'), {
		window: windowObj,
		channel,
		console,
		Blob,
		Date: FakeDate,
		Event,
		CustomEvent: typeof CustomEvent === 'function' ? CustomEvent : undefined,
		AbortController,
		Response,
		Headers,
		URL,
		DecompressionStream,
		TextDecoder,
		TextEncoder,
		atob,
		btoa,
		performance: { now: () => 0 },
		document: {
			dispatchEvent() {},
			getElementById: (id) => (id === 'root' ? { _reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } } } : null),
		},
		localStorage: {
			getItem: (k) => (Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null),
			setItem: (k, v) => { storage[k] = String(v); },
			removeItem: (k) => { delete storage[k]; },
			key: (i) => Object.keys(storage)[i] ?? null,
			get length() { return Object.keys(storage).length; },
		},
		betterncm: { fs: { readFileText: () => '' } },
		fetch: sandboxFetch,
		setTimeout,
		clearTimeout,
		setInterval: () => 1,
		clearInterval: () => {},
		legacyNativeCmder: { appendRegisterCall() {} },
	});
	const api = windowObj.rnpLyricAlignerBridge;

	// 1. AMLL mirror preference: mirror 1 fails, mirror 2 succeeds -> next song tries mirror 2 FIRST
	const res1 = await api.fetchAmllTtmlLyrics('10001');
	assert.ok(res1?.yrc?.lyric);
	assert.equal(mirrorCalls.length, 2);
	assert.ok(mirrorCalls[0].includes('bikonoo'));
	assert.ok(mirrorCalls[1].includes('dimeta'));

	mirrorCalls.length = 0;
	const res2 = await api.fetchAmllTtmlLyrics('10002');
	assert.ok(res2?.yrc?.lyric);
	assert.equal(mirrorCalls.length, 1);
	assert.ok(mirrorCalls[0].includes('dimeta'), 'preferred mirror should be tried first');

	// 2. Miss-cache TTL: 404 cached for 5 min, then re-fetched after expiry
	assert.equal(await api.fetchAmllTtmlLyrics('10003'), null);
	assert.equal(ttlSongCalls, 1);
	fakeNow += 60 * 1000;
	assert.equal(await api.fetchAmllTtmlLyrics('10003'), null);
	assert.equal(ttlSongCalls, 1, 'miss should stay cached within TTL');
	ttlSongReturns200 = true;
	fakeNow += 5 * 60 * 1000;
	const res3 = await api.fetchAmllTtmlLyrics('10003');
	assert.ok(res3?.yrc?.lyric, 'miss should expire after 5 minutes and re-fetch');
	assert.equal(ttlSongCalls, 2);

	// 3. resolveBestWordLyric timeout cap returns already-resolved candidate promptly and aborts slow sources
	const officialYrc = [
		'[1000,1000](1000,500,0)官(1500,500,0)一',
		'[2000,1000](2000,500,0)官(2500,500,0)二',
		'[3000,1000](3000,500,0)官(3500,500,0)三',
	].join('\n');
	const t0 = origDateNow();
	const capped = await api.resolveBestWordLyric({
		songId: '10004',
		rawLyrics: { yrc: { lyric: officialYrc } },
		hasOfficialYrc: true,
		fetchImpl: sandboxFetch,
		timeoutMs: 120,
	});
	const elapsed = origDateNow() - t0;
	assert.equal(capped?.sourceKey, 'official');
	assert.equal(slowAborted, true, 'slow external requests must be aborted on timeout cap');
	assert.ok(elapsed < 400, `expected timeout cap < 400ms, got ${elapsed}ms`);

	// 4. window.fetch forwards init.signal into interceptor race and aborts cleanly
	const callerCtrl = new AbortController();
	const fetchPromise = windowObj.fetch('https://music.163.com/api/song/lyric/v1?id=10004', { signal: callerCtrl.signal });
	await new Promise((r) => setTimeout(r, 30));
	callerCtrl.abort();
	const fetchRes = await fetchPromise;
	assert.equal(fetchRes.status, 200);
	assert.equal(reqSignalAborted, true, 'aborting caller fetch signal must abort in-flight AMLL fetch');
});

test('English syllable-level prediction splits multi-syllable words and preserves spaces in YRC', () => {
	const h = createHarness();
	const cases = [
		['beautiful', ['beau', 'ti', 'ful']],
		['Beautiful', ['Beau', 'ti', 'ful']],
		['tomorrow', ['to', 'mor', 'row']],
		['forever', ['for', 'ev', 'er']],
		['remember', ['re', 'mem', 'ber']],
		['melody', ['mel', 'o', 'dy']],
		['wonderful', ['won', 'der', 'ful']],
		['running', ['run', 'ning']],
		['the', ['the']],
		['you', ['you']],
		['night', ['night']],
		['through', ['through']],
		["don't", ["don't"]],
	];
	for (const [word, expected] of cases) {
		const got = Array.from(h.api.splitEnglishWordToSyllables(word));
		assert.deepEqual(got, expected, `unexpected split for ${word}`);
		assert.equal(got.join(''), word);
	}

	const sylSpans = h.api.predictLineAlignment('beautiful tomorrow', 1000, 3000, { lang: 'en', enSyllables: true });
	assert.deepEqual(
		Array.from(sylSpans, (s) => 'beautiful tomorrow'.slice(s.start_char, s.end_char)),
		['beau', 'ti', 'ful', 'to', 'mor', 'row'],
	);
	for (let i = 1; i < sylSpans.length; i += 1) {
		assert.ok(sylSpans[i].start_ms >= sylSpans[i - 1].end_ms);
	}
	const injected = h.api.injectYrcIntoApiResponse(
		'https://music.163.com/api/song/lyric/v1?id=12345',
		{ lrc: { lyric: '[00:01.000]beautiful tomorrow\n[00:04.000]end' } },
	);
	assert.equal(injected.modified, true);
	const firstYrcLine = injected.data.yrc.lyric.split('\n')[0];
	const words = parseYrcWords(firstYrcLine);
	assert.deepEqual(words.map((w) => w.text), ['beau', 'ti', 'ful ', 'to', 'mor', 'row']);

	const wordSpans = h.api.predictLineAlignment('beautiful tomorrow', 1000, 3000, { lang: 'en', enSyllables: false });
	assert.deepEqual(
		Array.from(wordSpans, (s) => 'beautiful tomorrow'.slice(s.start_char, s.end_char)),
		['beautiful', 'tomorrow'],
	);
	assert.equal(h.api.getConfig().enSyllables, true);

	// Accented loanword on the same line must not disable English syllable splitting
	const mixedSpans = h.api.predictLineAlignment('café beautiful', 1000, 3000, { lang: 'en', enSyllables: true });
	assert.deepEqual(
		Array.from(mixedSpans, (s) => 'café beautiful'.slice(s.start_char, s.end_char)),
		['café', 'beau', 'ti', 'ful'],
	);
});

test('whole-word English model cache expands consistently into syllables while preserving pre-split syllables', async () => {
	const songId = '555123';
	const lineText = 'beautiful tomorrow';
	const key = `hubertfa-lyrics-timing-v4-${songId}-legacyword`;
	const h = createHarness({
		initialStorage: {
			'hubertfa-lyrics-align-version': '3',
			[key]: JSON.stringify({
				version: 'v4',
				alignVersion: '3',
				updatedAt: Date.now(),
				songId,
				lineTexts: { 0: lineText },
				lineStarts: { 0: 1000 },
				entries: [[0, [
					{ start_char: 0, end_char: 9, start_ms: 1000, end_ms: 2200 },
					{ start_char: 10, end_char: 18, start_ms: 2200, end_ms: 3400 },
				]]],
			}),
		},
	});
	const injected = h.api.injectYrcIntoApiResponse(
		`https://music.163.com/api/song/lyric/v1?id=${songId}`,
		{ lrc: { lyric: `[00:01.000]${lineText}\n[00:04.000]end` } },
	);
	assert.equal(injected.modified, true);
	const words = parseYrcWords(injected.data.yrc.lyric.split('\n')[0]);
	assert.deepEqual(words.map((w) => w.text), ['beau', 'ti', 'ful ', 'to', 'mor', 'row']);
	assert.equal(words[0].time, 1000);
	assert.equal(words[2].time + words[2].duration, 2200);
	assert.equal(words[3].time, 2200);
	assert.equal(words[5].time + words[5].duration, 3400);

	// Already-syllabified model spans (contiguous sub-word offsets) keep exact timestamps untouched
	const sylKey = `hubertfa-lyrics-timing-v4-${songId}-presplit`;
	const h2 = createHarness({
		initialStorage: {
			'hubertfa-lyrics-align-version': '3',
			[sylKey]: JSON.stringify({
				version: 'v4',
				alignVersion: '3',
				updatedAt: Date.now(),
				songId,
				lineTexts: { 0: 'beautiful' },
				lineStarts: { 0: 1000 },
				entries: [[0, [
					{ start_char: 0, end_char: 4, start_ms: 1000, end_ms: 1300 },
					{ start_char: 4, end_char: 6, start_ms: 1300, end_ms: 1500 },
					{ start_char: 6, end_char: 9, start_ms: 1500, end_ms: 2200 },
				]]],
			}),
		},
	});
	const injected2 = h2.api.injectYrcIntoApiResponse(
		`https://music.163.com/api/song/lyric/v1?id=${songId}`,
		{ lrc: { lyric: '[00:01.000]beautiful\n[00:03.000]end' } },
	);
	const words2 = parseYrcWords(injected2.data.yrc.lyric.split('\n')[0]);
	assert.deepEqual(words2.map((w) => [w.text, w.time, w.duration]), [
		['beau', 1000, 300],
		['ti', 1300, 200],
		['ful', 1500, 700],
	]);
});

test('phoneme prediction upgrades: pause separation, tail concentration, stress/particles, local tempo, and audio envelope calibration', () => {
	const h = createHarness();

	// 1. Punctuation pause leaves a real silent gap between clauses
	const pauseSpans = h.api.predictLineAlignment('你好，世界', 1000, 3000, { lang: 'zh', msPerWeight: 380 });
	assert.equal(pauseSpans.length, 4);
	assert.ok(pauseSpans[2].start_ms > pauseSpans[1].end_ms, `expected comma pause gap (${pauseSpans[1].end_ms} -> ${pauseSpans[2].start_ms})`);

	// 2. Long sparse line concentrates excess time on the final token instead of slowing the whole line
	const longSpans = h.api.predictLineAlignment('星光闪耀', 0, 6000, { lang: 'zh', msPerWeight: 300 });
	const bodyAvg = (longSpans[0].end_ms - longSpans[0].start_ms + longSpans[1].end_ms - longSpans[1].start_ms + longSpans[2].end_ms - longSpans[2].start_ms) / 3;
	const tailDur = longSpans[3].end_ms - longSpans[3].start_ms;
	assert.ok(tailDur > bodyAvg * 1.5, `expected tail (${tailDur}ms) > body avg (${bodyAvg.toFixed(1)}ms) * 1.5`);

	// 3. Chinese light particle compression & English function word / syllable stress
	const zhLight = h.api.predictLineAlignment('光的阴影', 0, 3000, { lang: 'zh', msPerWeight: 380 });
	assert.ok(
		(zhLight[0].end_ms - zhLight[0].start_ms) > (zhLight[1].end_ms - zhLight[1].start_ms) * 1.15,
		`expected 光 (${zhLight[0].end_ms - zhLight[0].start_ms}) > 的 (${zhLight[1].end_ms - zhLight[1].start_ms}) * 1.15`,
	);
	const enFunc = h.api.predictLineAlignment('the night sky', 0, 3000, { lang: 'en', enSyllables: false, msPerWeight: 380 });
	assert.ok(
		(enFunc[1].end_ms - enFunc[1].start_ms) > (enFunc[0].end_ms - enFunc[0].start_ms) * 1.4,
		'expected night > the',
	);
	const tom = h.api.predictLineAlignment('tomorrow end', 0, 3000, { lang: 'en', enSyllables: true, msPerWeight: 380 });
	assert.ok(
		(tom[1].end_ms - tom[1].start_ms) > (tom[0].end_ms - tom[0].start_ms),
		`expected stressed mor (${tom[1].end_ms - tom[1].start_ms}) > unstressed to (${tom[0].end_ms - tom[0].start_ms})`,
	);

	// 4. Segmented local tempo adapts faster chorus vs slower verse
	const jobs = [
		{ idx: 0, start: 0, length: 4500, text: '轻轻的风吹过', isLastLine: false },
		{ idx: 1, start: 4500, length: 4500, text: '慢慢的云飘走', isLastLine: false },
		{ idx: 2, start: 9000, length: 4500, text: '静静的夜停留', isLastLine: false },
		{ idx: 3, start: 13500, length: 4500, text: '轻轻的梦醒来', isLastLine: false },
		{ idx: 4, start: 18000, length: 1800, text: '我飞快地奔跑穿越人海和山河', isLastLine: false },
		{ idx: 5, start: 19800, length: 1800, text: '我飞快地追逐阳光和那片星海', isLastLine: false },
		{ idx: 6, start: 21600, length: 1800, text: '我飞快地歌唱所有梦想和未来', isLastLine: false },
		{ idx: 7, start: 23400, length: 1800, text: '我飞快地拥抱自由和此刻光彩', isLastLine: false },
	];
	const tempos = h.api.estimateLocalTempos(jobs, 'zh');
	assert.ok(tempos.get(0) > tempos.get(6), `expected slow verse (${tempos.get(0)}) > fast section (${tempos.get(6)})`);

	// 5. Audio envelope calibration detects 500ms onset and 2000ms offset from synthetic 48kHz PCM
	const sr = 48000;
	const totalSamples = sr * 3;
	const pcm = new Int16Array(totalSamples);
	for (let i = Math.round(sr * 0.5); i < Math.round(sr * 2.0); i += 1) {
		pcm[i] = Math.round(Math.sin((2 * Math.PI * 1000 * i) / sr) * 14000);
	}
	const base = h.api.predictLineAlignment('你好世界', 10000, 3000, { lang: 'zh', msPerWeight: 380 });
	const cal = h.api.calibrateLineWithAudioEnvelope(pcm, 10000, 3000, base, sr);
	assert.ok(cal && cal.length === 4, 'envelope calibration should return 4 remapped spans');
	assert.ok(Math.abs(cal[0].start_ms - 10500) <= 80, `expected onset near 10500, got ${cal[0].start_ms}`);
	assert.ok(Math.abs(cal[3].end_ms - 12000) <= 100, `expected offset near 12000, got ${cal[3].end_ms}`);

	// Flat constant noise (low SNR) must safely return null
	const flatNoise = new Int16Array(totalSamples);
	for (let i = 0; i < totalSamples; i += 1) {
		flatNoise[i] = Math.round(Math.sin((2 * Math.PI * 1000 * i) / sr) * 8000);
	}
	assert.equal(h.api.calibrateLineWithAudioEnvelope(flatNoise, 10000, 3000, base, sr), null);
});

test('server auto-launch command, hide-tray, follow-process, and executablePath auto-learning', async () => {
	const execCalls = [];
	const storage = Object.create(null);
	storage['hubertfa-lyrics-auto-launch-server'] = 'true';
	storage['hubertfa-lyrics-hide-server-tray'] = 'true';
	storage['hubertfa-lyrics-follow-ncm-exit'] = 'true';
	const windowObj = { setTimeout, clearTimeout };
	const store = { getState: () => ({ playing: {} }), subscribe() {} };
	const channel = {
		call() {},
		registerCall: Object.assign(() => {}, { __rnpMultiplexer: { addListener() {}, removeListener() {} } }),
	};
	const sandboxFetch = async (url) => {
		if (String(url).includes('/health')) {
			return {
				ok: true,
				json: async () => ({
					ok: true,
					serverVersion: '0.4.1',
					apiVersion: 1,
					minPluginVersion: '0.3.0',
					executablePath: 'D:\\Tools\\LyricAlignerServer\\LyricAlignerServer.exe',
				}),
			};
		}
		return { ok: true, json: async () => ({ ok: true }) };
	};
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8'), {
		window: windowObj,
		channel,
		console,
		Blob,
		Event,
		AbortController,
		Response,
		Headers,
		URL,
		DecompressionStream,
		TextDecoder,
		TextEncoder,
		atob,
		btoa,
		performance: { now: () => 0 },
		document: {
			dispatchEvent() {},
			getElementById: (id) => (id === 'root' ? { _reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } } } : null),
		},
		localStorage: {
			getItem: (k) => (Object.prototype.hasOwnProperty.call(storage, k) ? storage[k] : null),
			setItem: (k, v) => { storage[k] = String(v); },
			removeItem: (k) => { delete storage[k]; },
			key: (i) => Object.keys(storage)[i] ?? null,
			get length() { return Object.keys(storage).length; },
		},
		betterncm: {
			fs: { readFileText: () => '' },
			app: { exec: (cmd, ele, wait) => execCalls.push({ cmd, ele, wait }) },
		},
		fetch: sandboxFetch,
		setTimeout,
		clearTimeout,
		setInterval: () => 1,
		clearInterval: () => {},
		legacyNativeCmder: { appendRegisterCall() {} },
	});
	const api = windowObj.rnpLyricAlignerBridge;

	const defaultCmd = api.buildServerLaunchCommand();
	assert.ok(defaultCmd.includes('%LOCALAPPDATA%\\LyricAlignerServer\\current\\LyricAlignerServer.exe'));
	assert.ok(defaultCmd.includes('--no-tray'));
	assert.ok(defaultCmd.includes('--follow-process cloudmusic.exe'));
	assert.equal(api.tryAutoLaunchServer(), true);
	assert.equal(execCalls.length, 1);
	assert.equal(execCalls[0].cmd, defaultCmd);

	// Heartbeat auto-learns executablePath when unset
	assert.equal(await api.sendServerHeartbeat(true), true);
	assert.equal(storage['hubertfa-lyrics-server-exe-path'], 'D:\\Tools\\LyricAlignerServer\\LyricAlignerServer.exe');
	assert.equal(api.buildServerLaunchCommand(), '"D:\\Tools\\LyricAlignerServer\\LyricAlignerServer.exe" --no-tray --follow-process cloudmusic.exe');
	assert.equal(api.getConfig().autoLaunchServer, true);
	assert.equal(api.getConfig().followNcmExit, true);
	assert.equal(api.getConfig().hideServerTray, true);
});
