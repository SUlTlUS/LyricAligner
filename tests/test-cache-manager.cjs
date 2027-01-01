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
	Object.assign(storage, initialStorage);

	const events = [];
	const window = { setTimeout() {}, clearTimeout() {} };
	vm.runInNewContext(MAIN_BUNDLE, {
		window,
		localStorage: storage,
		console,
		Blob,
		Event,
		CustomEvent: class CustomEvent {
			constructor(type, opts) {
				this.type = type;
				this.detail = opts?.detail;
			}
		},
		AbortController,
		document: {
			dispatchEvent(ev) { events.push(ev); },
			getElementById() { return null; },
		},
		fetch: async () => ({ ok: true, async json() { return {}; } }),
	});
	return { api: window.rnpLyricAlignerBridge, storage, events };
}

function makeTimingEntry({ songId, songName, artist, mode, alignVersion = '3', updatedAt, lineCount = 2 }) {
	const entries = [];
	for (let i = 0; i < lineCount; i += 1) {
		entries.push([i, [{ start_char: 0, end_char: 1, start_ms: i * 1000, end_ms: i * 1000 + 500 }]]);
	}
	return JSON.stringify({
		version: 'v5',
		alignVersion,
		songId,
		songName,
		artist,
		mode,
		totalLines: lineCount + 1,
		updatedAt,
		entries,
	});
}

test('listCachedSongs and getCacheStats categorize online, local, and legacy entries', () => {
	const kOnline = 'hubertfa-lyrics-timing-v5-101-abc';
	const kLocal = 'hubertfa-lyrics-timing-v5-loc1-def';
	const kLegacyVer = 'hubertfa-lyrics-timing-v3-202-ghi';
	const kOldAlign = 'hubertfa-lyrics-timing-v2-303-jkl';

	const h = createHarness({
		[kOnline]: makeTimingEntry({ songId: '101', songName: 'Online Song', artist: 'Singer A', mode: 'online', updatedAt: 1000, lineCount: 3 }),
		[kLocal]: makeTimingEntry({ songId: 'loc1', songName: 'Local Song', artist: 'Singer B', mode: 'local', updatedAt: 3000, lineCount: 2 }),
		[kLegacyVer]: makeTimingEntry({ songId: '202', songName: 'Old V3 Song', artist: 'Singer C', mode: 'online', updatedAt: 2000, lineCount: 1 }),
		[kOldAlign]: makeTimingEntry({ songId: '303', songName: 'Old Align Song', artist: 'Singer D', mode: 'local', alignVersion: '2', updatedAt: 500, lineCount: 4 }),
	});

	const stats = h.api.getCacheStats();
	assert.equal(stats.current, 2);
	assert.equal(stats.legacy, 2);
	assert.equal(stats.online, 2);
	assert.equal(stats.local, 2);
	assert.equal(stats.totalSongs, 4);
	assert.equal(stats.totalLines, 10);
	assert.ok(stats.totalBytes > 100);

	const songs = h.api.listCachedSongs();
	assert.equal(songs.length, 4);
	assert.deepEqual(Array.from(songs.map((s) => s.songName)), ['Local Song', 'Old V3 Song', 'Online Song', 'Old Align Song']);
	assert.equal(songs[0].mode, 'local');
	assert.equal(songs[0].isLegacy, false);
	assert.equal(songs[1].isLegacy, true);
	assert.equal(songs[3].isLegacy, true);
});

test('deleteCachedSong deletes single key and emits cache-cleared event', () => {
	const k1 = 'hubertfa-lyrics-timing-v5-111-a';
	const k2 = 'hubertfa-lyrics-timing-v5-222-b';
	const h = createHarness({
		[k1]: makeTimingEntry({ songId: '111', songName: 'One', mode: 'online', updatedAt: 1 }),
		[k2]: makeTimingEntry({ songId: '222', songName: 'Two', mode: 'online', updatedAt: 2 }),
	});
	h.events.length = 0;

	assert.equal(h.api.deleteCachedSong('hubertfa-lyrics-enabled'), false);
	assert.equal(h.api.deleteCachedSong(k1), true);
	assert.equal(h.storage[k1], undefined);
	assert.ok(h.storage[k2]);
	assert.equal(h.api.deleteCachedSong(k1), false);

	const ev = h.events.find((e) => e.type === h.api.EVENTS.CACHE_CLEARED);
	assert.ok(ev);
	assert.equal(ev.detail.scope, 'keys');
	assert.deepEqual(Array.from(ev.detail.keys), [k1]);
});

test('clearCacheByCategory removes only matching category entries', () => {
	const kOnline = 'hubertfa-lyrics-timing-v5-101-a';
	const kLocal = 'hubertfa-lyrics-timing-v5-102-b';
	const kLegacy = 'hubertfa-lyrics-timing-v3-103-c';
	const seed = () => ({
		[kOnline]: makeTimingEntry({ songId: '101', songName: 'Online', mode: 'online', updatedAt: 1 }),
		[kLocal]: makeTimingEntry({ songId: '102', songName: 'Local', mode: 'local', updatedAt: 2 }),
		[kLegacy]: makeTimingEntry({ songId: '103', songName: 'Legacy', mode: 'online', updatedAt: 3 }),
	});

	const hOnline = createHarness(seed());
	assert.equal(hOnline.api.clearCacheByCategory('online'), 2);
	assert.equal(hOnline.storage[kOnline], undefined);
	assert.equal(hOnline.storage[kLegacy], undefined);
	assert.ok(hOnline.storage[kLocal]);

	const hLocal = createHarness(seed());
	assert.equal(hLocal.api.clearCacheByCategory('local'), 1);
	assert.equal(hLocal.storage[kLocal], undefined);
	assert.ok(hLocal.storage[kOnline]);
	assert.ok(hLocal.storage[kLegacy]);

	const hLegacy = createHarness(seed());
	assert.equal(hLegacy.api.clearCacheByCategory('legacy'), 1);
	assert.equal(hLegacy.storage[kLegacy], undefined);
	assert.ok(hLegacy.storage[kOnline]);
	assert.ok(hLegacy.storage[kLocal]);

	const hAll = createHarness(seed());
	assert.equal(hAll.api.clearCacheByCategory('all'), 3);
	assert.equal(hAll.api.getCacheStats().totalSongs, 0);
});

test('local unencrypted track alignment persists to localStorage and hits cache on reload', async () => {
	const localPath = 'C:\\Music\\demo.flac';
	const storage = Object.create({
		getItem(k) { return this[k] ?? null; },
		setItem(k, v) { this[k] = v; },
		removeItem(k) { delete this[k]; },
	});
	storage['hubertfa-lyrics-amll-enabled'] = 'false';
	storage['hubertfa-lyrics-cross-platform-enabled'] = 'false';
	storage['hubertfa-lyrics-local-onnx-enabled'] = 'true';
	const store = {
		getState: () => ({
			playing: {
				trackFileType: 'local',
				curPlaying: {
					localTrack: { filename: localPath, encryptFile: false, title: 'Demo Song', artist: 'Demo Artist' },
				},
			},
		}),
		subscribe() {},
	};
	const loadApi = () => {
		const window = { setTimeout() {}, clearTimeout() {} };
		vm.runInNewContext(MAIN_BUNDLE, {
			window,
			localStorage: storage,
			console,
			Blob,
			Event,
			AbortController,
			document: {
				dispatchEvent() {},
				getElementById: () => ({
					_reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } },
				}),
			},
			betterncm: { fs: { readFileBinary: async () => new Uint8Array(64).buffer } },
			AudioContext: class {
				async decodeAudioData() {
					return { sampleRate: 16000, numberOfChannels: 1, length: 16000, getChannelData: () => new Float32Array(16000) };
				}
				async close() {}
			},
			fetch: async () => { throw new Error('unexpected fetch'); },
		});
		return window.rnpLyricAlignerBridge;
	};

	let fullCalls = 0;
	const api1 = loadApi();
	api1.neri.defaultNeriEngine.isReady = () => true;
	api1.neri.defaultNeriEngine.alignFullAudio = async () => {
		fullCalls += 1;
		return new Map([[0, [{ start_char: 0, end_char: 2, start_ms: 1000, end_ms: 2500 }]]]);
	};
	const lines = [{ time: 1000, duration: 2000, originalLyric: '测试' }];
	const r1 = await api1.alignLyrics({ songId: 'loc-demo', lines });
	assert.equal(fullCalls, 1);
	assert.ok(r1?.yrc?.lyric?.includes('测试'));

	const stats = api1.getCacheStats();
	assert.equal(stats.local, 1);
	const list = api1.listCachedSongs();
	assert.equal(list.length, 1);
	assert.equal(list[0].mode, 'local');
	assert.equal(list[0].songName, 'Demo Song');

	// Reload fresh instance (empty memory cache): must hit persisted localStorage cache with 0 alignFullAudio calls
	const api2 = loadApi();
	api2.neri.defaultNeriEngine.isReady = () => true;
	api2.neri.defaultNeriEngine.alignFullAudio = async () => {
		fullCalls += 1;
		return new Map();
	};
	const r2 = await api2.alignLyrics({ songId: 'loc-demo', lines });
	assert.equal(fullCalls, 1, 'reloaded local track must hit persistent localStorage cache');
	assert.equal(r2?.yrc?.lyric, r1?.yrc?.lyric);
});

function createMockIndexedDB() {
	const dbs = new Map();
	return {
		open(name) {
			const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
			setImmediate(() => {
				let stores = dbs.get(name);
				let isNew = false;
				if (!stores) {
					stores = new Map();
					dbs.set(name, stores);
					isNew = true;
				}
				const db = {
					objectStoreNames: { contains: (s) => stores.has(s) },
					createObjectStore: (s) => {
						if (!stores.has(s)) stores.set(s, new Map());
						return {};
					},
					close() {},
					transaction(s) {
						const map = stores.get(s) || new Map();
						const makeReq = (fn) => {
							const r = { result: undefined, error: null, onsuccess: null, onerror: null };
							setImmediate(() => {
								r.result = fn();
								r.onsuccess?.();
							});
							return r;
						};
						return {
							objectStore() {
								return {
									get: (k) => makeReq(() => map.get(k)),
									put: (v, k) => makeReq(() => { map.set(k, v); return k; }),
									delete: (k) => makeReq(() => { map.delete(k); }),
									clear: () => makeReq(() => { map.clear(); }),
									getAllKeys: () => makeReq(() => [...map.keys()]),
									getAll: () => makeReq(() => [...map.values()]),
								};
							},
						};
					},
				};
				req.result = db;
				if (isNew) req.onupgradeneeded?.();
				req.onsuccess?.();
			});
			return req;
		},
		_dump(dbName, storeName) {
			return new Map(dbs.get(dbName)?.get(storeName) || []);
		},
	};
}

test('timing cache migrates localStorage to IndexedDB, stores >32 songs, and reloads cleanly', async () => {
	const mockIdb = createMockIndexedDB();
	const storage = Object.create({
		getItem(k) { return this[k] ?? null; },
		setItem(k, v) { this[k] = v; },
		removeItem(k) { delete this[k]; },
	});
	storage['hubertfa-lyrics-amll-enabled'] = 'false';
	storage['hubertfa-lyrics-cross-platform-enabled'] = 'false';
	storage['hubertfa-lyrics-local-onnx-enabled'] = 'true';
	// Seed 1 pre-existing localStorage entry that must be migrated to IndexedDB
	const legacySeedKey = 'hubertfa-lyrics-timing-v5-seed1-abc';
	storage[legacySeedKey] = makeTimingEntry({ songId: 'seed1', songName: 'Migrated Song', mode: 'online', updatedAt: 100 });

	const loadWithIdb = () => {
		const store = { getState: () => ({ playing: { trackFileType: 'online', resourceTrackId: 1 } }), subscribe() {} };
		const window = { setTimeout() {}, clearTimeout() {} };
		vm.runInNewContext(MAIN_BUNDLE, {
			window,
			localStorage: storage,
			indexedDB: mockIdb,
			console,
			Blob,
			Event,
			AbortController,
			document: {
				dispatchEvent() {},
				getElementById: () => ({ _reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } } }),
			},
			fetch: async () => { throw new Error('unexpected fetch'); },
		});
		return window.rnpLyricAlignerBridge;
	};

	const api1 = loadWithIdb();
	await api1.waitForTimingCacheReady();
	assert.equal(storage[legacySeedKey], undefined, 'migrated entry must be removed from localStorage');
	assert.equal(api1.getCacheStats().totalSongs, 1);

	// Save 40 songs via alignLyrics -> none evicted at 32
	api1.neri.defaultNeriEngine.isReady = () => true;
	const callbacks = new Map();
	// Directly test via deleteCachedSong / getCacheStats / alignLyrics using a harness with channel
	const channel = {
		call() {},
		registerCall: { __rnpMultiplexer: { addListener: (n, cb) => callbacks.set(n, cb), removeListener: (n) => callbacks.delete(n) } },
	};
	const loadWithChannel = (songIdRef) => {
		const store = { getState: () => ({ playing: { trackFileType: 'online', resourceTrackId: songIdRef.id } }), subscribe() {} };
		const window = { setTimeout() {}, clearTimeout() {} };
		vm.runInNewContext(MAIN_BUNDLE, {
			window,
			channel,
			localStorage: storage,
			indexedDB: mockIdb,
			console,
			Blob,
			Event,
			AbortController,
			document: {
				dispatchEvent() {},
				getElementById: () => ({ _reactRootContainer: { _internalRoot: { current: { memoizedProps: { store } } } } }),
			},
			fetch: async () => { throw new Error('unexpected fetch'); },
		});
		return window.rnpLyricAlignerBridge;
	};

	const songIdRef = { id: 1000 };
	const apiW = loadWithChannel(songIdRef);
	await apiW.waitForTimingCacheReady();
	apiW.neri.defaultNeriEngine.isReady = () => true;
	apiW.neri.defaultNeriEngine.alignLinePcm = async ({ lineStartMs }) => [
		{ start_char: 0, end_char: 2, start_ms: lineStartMs, end_ms: lineStartMs + 500 },
	];

	for (let i = 0; i < 40; i += 1) {
		songIdRef.id = 1000 + i;
		const abort = new AbortController();
		await apiW.alignLyrics({
			songId: String(songIdRef.id),
			lines: [{ time: 1000, duration: 1000, originalLyric: '测试' }],
			signal: abort.signal,
		});
		callbacks.get('audioplayer.onPlayProgress')(songIdRef.id, 1.0);
		callbacks.get('audioplayer.onAudioData')({ pts: 1000, data: new Int16Array(48 * 1000 * 2).buffer });
		await new Promise((r) => setImmediate(r));
		abort.abort();
	}
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(apiW.getCacheStats().totalSongs, 41, 'IndexedDB cache must hold migrated song + all 40 songs (>32 limit)');
	assert.equal(Object.keys(storage).filter((k) => k.startsWith('hubertfa-lyrics-timing-')).length, 0, 'new entries must not pollute localStorage');

	// Reload fresh instance backed by the same IndexedDB
	const apiReload = loadWithIdb();
	await apiReload.waitForTimingCacheReady();
	assert.equal(apiReload.getCacheStats().totalSongs, 41);

	const firstSongKey = apiReload.listCachedSongs().find((s) => s.songId === 'seed1').songKey;
	assert.equal(apiReload.deleteCachedSong(firstSongKey), true);
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(mockIdb._dump('lyric-aligner-timings-db', 'timings').has(firstSongKey), false);

	assert.equal(apiReload.clearCacheByCategory('online'), 40);
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(mockIdb._dump('lyric-aligner-timings-db', 'timings').size, 0);
});

test('timingCacheLimit defaults to 500, clamps range, and trimTimingCacheToLimit evicts oldest entries', async () => {
	const mockIdb = createMockIndexedDB();
	const storage = Object.create({
		getItem(k) { return this[k] ?? null; },
		setItem(k, v) { this[k] = v; },
		removeItem(k) { delete this[k]; },
	});
	storage['hubertfa-lyrics-amll-enabled'] = 'false';
	storage['hubertfa-lyrics-cross-platform-enabled'] = 'false';
	storage['hubertfa-lyrics-local-onnx-enabled'] = 'true';

	const loadWithLimit = (limitVal) => {
		if (limitVal === undefined) delete storage['hubertfa-lyrics-cache-limit'];
		else storage['hubertfa-lyrics-cache-limit'] = String(limitVal);
		const store = { getState: () => ({ playing: { trackFileType: 'online', resourceTrackId: 1 } }), subscribe() {} };
		const window = { setTimeout() {}, clearTimeout() {} };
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
		vm.runInNewContext(MAIN_BUNDLE, {
			window,
			channel,
			localStorage: storage,
			indexedDB: mockIdb,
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
			fetch: async () => { throw new Error('unexpected fetch'); },
		});
		return { api: window.rnpLyricAlignerBridge, callbacks };
	};

	const hDefault = loadWithLimit();
	assert.equal(hDefault.api.getConfig().timingCacheLimit, 500);

	assert.equal(loadWithLimit(10).api.getConfig().timingCacheLimit, 50);
	assert.equal(loadWithLimit(99999).api.getConfig().timingCacheLimit, 10000);

	// Seed 5 entries in IndexedDB and trim down to 2
	const dbDump = new Map();
	for (let i = 0; i < 5; i += 1) {
		dbDump.set(`hubertfa-lyrics-timing-v5-${100 + i}-k`, makeTimingEntry({ songId: String(100 + i), songName: `S${i}`, updatedAt: 100 + i }));
	}
	for (const [k, v] of dbDump) storage[k] = v;
	const { api } = loadWithLimit(200);
	await api.waitForTimingCacheReady();
	assert.equal(api.getCacheStats().totalSongs, 5);
	// Touch oldest song S0 (songId 100) via cache hit (injectYrcIntoApiResponse triggers loadCurrentVersionTimingsByTime -> LRU touch)
	const hitRes = api.injectYrcIntoApiResponse(
		'https://music.163.com/api/song/lyric/v1?id=100',
		{ lrc: { lyric: '[00:00.000]测' } },
	);
	assert.equal(hitRes.modified, true, 'expected S0 cache hit to trigger LRU touch');
	const evicted = api.trimTimingCacheToLimit(2);
	assert.equal(evicted, 3);
	const remaining = api.listCachedSongs().map((s) => s.songName);
	assert.deepEqual(Array.from(remaining), ['S0', 'S4']);
});
