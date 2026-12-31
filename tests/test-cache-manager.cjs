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
		version: 'v4',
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
	const kOnline = 'hubertfa-lyrics-timing-v4-101-abc';
	const kLocal = 'hubertfa-lyrics-timing-v4-loc1-def';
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
	const k1 = 'hubertfa-lyrics-timing-v4-111-a';
	const k2 = 'hubertfa-lyrics-timing-v4-222-b';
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
	const kOnline = 'hubertfa-lyrics-timing-v4-101-a';
	const kLocal = 'hubertfa-lyrics-timing-v4-102-b';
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
