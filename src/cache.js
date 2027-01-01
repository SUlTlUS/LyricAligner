'use strict';

const {
	STORAGE_PREFIX,
	MAX_SONG_YRC_CACHE,
	PLUGIN_VERSION,
	TIMING_CACHE_VERSION,
	timingPrefix,
	LA_EVENTS,
	songYrcCache,
	getTimingCacheLimit,
	emitLyricAlignerEvent,
} = require('./config');

const TIMING_DB_NAME = 'lyric-aligner-timings-db';
const TIMING_DB_VERSION = 1;
const TIMING_STORE_NAME = 'timings';
const MAX_PERSISTED_TIMING_CACHE = 500;
const idbTimingMirror = new Map();
let idbEnabled = false;
let idbInitPromise = null;

const openTimingDb = () => new Promise((resolve, reject) => {
	if (typeof indexedDB === 'undefined' || typeof indexedDB?.open !== 'function') {
		resolve(null);
		return;
	}
	const req = indexedDB.open(TIMING_DB_NAME, TIMING_DB_VERSION);
	req.onupgradeneeded = () => {
		const db = req.result;
		if (!db.objectStoreNames.contains(TIMING_STORE_NAME)) {
			db.createObjectStore(TIMING_STORE_NAME);
		}
	};
	req.onsuccess = () => resolve(req.result);
	req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
});

const idbTimingPut = async (key, raw) => {
	try {
		const db = await openTimingDb();
		if (!db) return false;
		return await new Promise((resolve) => {
			const tx = db.transaction(TIMING_STORE_NAME, 'readwrite');
			const req = tx.objectStore(TIMING_STORE_NAME).put(String(raw), key);
			req.onsuccess = () => { db.close(); resolve(true); };
			req.onerror = () => { db.close(); resolve(false); };
		});
	} catch (_) {
		return false;
	}
};

const idbTimingDelete = async (key) => {
	try {
		const db = await openTimingDb();
		if (!db) return false;
		return await new Promise((resolve) => {
			const tx = db.transaction(TIMING_STORE_NAME, 'readwrite');
			const req = tx.objectStore(TIMING_STORE_NAME).delete(key);
			req.onsuccess = () => { db.close(); resolve(true); };
			req.onerror = () => { db.close(); resolve(false); };
		});
	} catch (_) {
		return false;
	}
};

const idbTimingClear = async () => {
	try {
		const db = await openTimingDb();
		if (!db) return false;
		return await new Promise((resolve) => {
			const tx = db.transaction(TIMING_STORE_NAME, 'readwrite');
			const req = tx.objectStore(TIMING_STORE_NAME).clear();
			req.onsuccess = () => { db.close(); resolve(true); };
			req.onerror = () => { db.close(); resolve(false); };
		});
	} catch (_) {
		return false;
	}
};

const initTimingIdb = () => {
	if (idbInitPromise) return idbInitPromise;
	if (typeof indexedDB === 'undefined' || typeof indexedDB?.open !== 'function') {
		idbInitPromise = Promise.resolve(false);
		return idbInitPromise;
	}
	idbInitPromise = (async () => {
		try {
			const db = await openTimingDb();
			if (!db) return false;
			await new Promise((resolve) => {
				const tx = db.transaction(TIMING_STORE_NAME, 'readonly');
				const store = tx.objectStore(TIMING_STORE_NAME);
				if (typeof store.getAllKeys === 'function' && typeof store.getAll === 'function') {
					const keysReq = store.getAllKeys();
					const valsReq = store.getAll();
					let keys = null;
					let vals = null;
					const done = () => {
						if (keys !== null && vals !== null) {
							for (let i = 0; i < keys.length; i += 1) {
								if (typeof vals[i] === 'string' && !idbTimingMirror.has(String(keys[i]))) {
									idbTimingMirror.set(String(keys[i]), vals[i]);
								}
							}
							db.close();
							resolve();
						}
					};
					keysReq.onsuccess = () => { keys = keysReq.result || []; done(); };
					valsReq.onsuccess = () => { vals = valsReq.result || []; done(); };
					keysReq.onerror = () => { db.close(); resolve(); };
					valsReq.onerror = () => { db.close(); resolve(); };
				} else if (typeof store.openCursor === 'function') {
					const req = store.openCursor();
					req.onsuccess = () => {
						const cur = req.result;
						if (cur) {
							if (typeof cur.value === 'string' && !idbTimingMirror.has(String(cur.key))) {
								idbTimingMirror.set(String(cur.key), cur.value);
							}
							cur.continue();
						} else {
							db.close();
							resolve();
						}
					};
					req.onerror = () => { db.close(); resolve(); };
				} else {
					db.close();
					resolve();
				}
			});
			// Migrate existing localStorage timing entries into IndexedDB
			const legacyLsPrefix = STORAGE_PREFIX + 'timing-';
			const toMigrate = [];
			try {
				for (const k of Object.keys(localStorage)) {
					if (!k.startsWith(legacyLsPrefix)) continue;
					const raw = localStorage.getItem(k);
					if (raw) toMigrate.push([k, raw]);
				}
			} catch (_) {}
			for (const [k, raw] of toMigrate) {
				if (!idbTimingMirror.has(k)) {
					idbTimingMirror.set(k, raw);
					await idbTimingPut(k, raw);
				}
				try { localStorage.removeItem(k); } catch (_) {}
			}
			idbEnabled = true;
			return true;
		} catch (_) {
			return false;
		}
	})();
	return idbInitPromise;
};

const waitForTimingCacheReady = () => idbInitPromise || Promise.resolve(false);

const getTimingRaw = (key) => {
	if (idbTimingMirror.has(key)) return idbTimingMirror.get(key);
	try {
		return localStorage.getItem(key);
	} catch (_) {
		return null;
	}
};

const getAllTimingEntries = () => {
	const map = new Map();
	const prefix = STORAGE_PREFIX + 'timing-';
	try {
		for (const k of Object.keys(localStorage)) {
			if (!k.startsWith(prefix)) continue;
			const raw = localStorage.getItem(k);
			if (raw !== null && raw !== undefined) map.set(k, raw);
		}
	} catch (_) {}
	for (const [k, raw] of idbTimingMirror.entries()) {
		if (k.startsWith(prefix)) map.set(k, raw);
	}
	return map;
};

const removeTimingKeyEverywhere = (key) => {
	idbTimingMirror.delete(key);
	if (idbEnabled || (typeof indexedDB !== 'undefined' && typeof indexedDB?.open === 'function')) {
		idbTimingDelete(key);
	}
	try { localStorage.removeItem(key); } catch (_) {}
};

const clearAllTimingStorage = () => {
	idbTimingMirror.clear();
	if (idbEnabled || (typeof indexedDB !== 'undefined' && typeof indexedDB?.open === 'function')) {
		idbTimingClear();
	}
	try {
		for (const k of Object.keys(localStorage)) {
			if (k.startsWith(STORAGE_PREFIX + 'timing-')) localStorage.removeItem(k);
		}
	} catch (_) {}
};

initTimingIdb();

const timingKey = (songId, fingerprint) => {
	let h = 2166136261;
	for (let i = 0; i < fingerprint.length; i++) h = Math.imul(h ^ fingerprint.charCodeAt(i), 16777619);
	return timingPrefix + songId + '-' + (h >>> 0);
};

const trimTimingCacheToLimit = (limit = getTimingCacheLimit(), excludeKey = '') => {
	const cap = Math.max(1, Math.floor(Number(limit) || 500));
	let removed = 0;
	const useIdb = idbEnabled || (typeof indexedDB !== 'undefined' && typeof indexedDB?.open === 'function');
	if (useIdb) {
		if (idbTimingMirror.size <= cap) return 0;
		const ranked = [];
		for (const [ek, raw] of idbTimingMirror.entries()) {
			if (ek === excludeKey) continue;
			let ts = 0;
			try { ts = Number(JSON.parse(raw)?.updatedAt) || 0; } catch (_) {}
			ranked.push([ek, ts]);
		}
		ranked.sort((a, b) => a[1] - b[1]);
		while (idbTimingMirror.size > cap && ranked.length > 0) {
			const [evictKey] = ranked.shift();
			removeTimingKeyEverywhere(evictKey);
			removed += 1;
		}
	} else {
		const lsCap = Math.min(cap, MAX_SONG_YRC_CACHE);
		const keys = Object.keys(localStorage).filter((k) => k.startsWith(timingPrefix) && k !== excludeKey);
		const ranked = keys.map((ek) => {
			let ts = 0;
			try { ts = Number(JSON.parse(localStorage.getItem(ek))?.updatedAt) || 0; } catch (_) {}
			return [ek, ts];
		});
		ranked.sort((a, b) => a[1] - b[1]);
		const targetCount = excludeKey ? Math.max(0, lsCap - 1) : lsCap;
		while (ranked.length > targetCount) {
			const [evictKey] = ranked.shift();
			try { localStorage.removeItem(evictKey); } catch (_) {}
			removed += 1;
		}
	}
	return removed;
};

const saveTimings = (key, aligned, legacyKeys = [], meta = null) => {
	try {
		const envelope = {
			version: TIMING_CACHE_VERSION,
			pluginVersion: PLUGIN_VERSION,
			alignVersion: 'neri-v3',
			updatedAt: Date.now(),
			entries: [...aligned],
		};
		if (meta && typeof meta === 'object') {
			if (meta.songId) envelope.songId = String(meta.songId);
			if (meta.songName) envelope.songName = String(meta.songName).slice(0, 120);
			if (meta.artist) envelope.artist = String(meta.artist).slice(0, 120);
			if (meta.mode) envelope.mode = meta.mode === 'local' ? 'local' : 'online';
			if (meta.lang) envelope.lang = String(meta.lang).slice(0, 16);
			if (Number(meta.totalLines) > 0) envelope.totalLines = Number(meta.totalLines);
			if (meta.lineTexts && typeof meta.lineTexts === 'object') envelope.lineTexts = meta.lineTexts;
		}
		const serialized = JSON.stringify(envelope);
		const useIdb = idbEnabled || (typeof indexedDB !== 'undefined' && typeof indexedDB?.open === 'function');
		const limit = getTimingCacheLimit();
		if (useIdb) {
			idbTimingMirror.set(key, serialized);
			idbTimingPut(key, serialized);
			try { localStorage.removeItem(key); } catch (_) {}
			trimTimingCacheToLimit(limit, key);
		} else {
			trimTimingCacheToLimit(limit, key);
			localStorage.setItem(key, serialized);
		}
		for (const oldKey of legacyKeys) {
			if (oldKey && oldKey !== key) removeTimingKeyEverywhere(oldKey);
		}
	} catch (_) { /* A full storage quota should not stop live updates. */ }
};

const parseTimingEntries = (raw) => {
	if (!raw) return null;
	const parsed = JSON.parse(raw);
	if (Array.isArray(parsed)) return { entries: parsed, version: '', alignVersion: '' };
	if (parsed && typeof parsed === 'object' && Array.isArray(parsed.entries)) {
		return {
			entries: parsed.entries,
			version: String(parsed.version ?? ''),
			alignVersion: String(parsed.alignVersion ?? ''),
		};
	}
	return null;
};

const touchTimingEntry = (key, raw) => {
	try {
		const obj = JSON.parse(raw);
		if (!obj || typeof obj !== 'object' || !Array.isArray(obj.entries) || obj.version !== TIMING_CACHE_VERSION) return;
		const now = Date.now();
		if (Number(obj.updatedAt) === now) return;
		obj.updatedAt = now;
		const serialized = JSON.stringify(obj);
		const useIdb = idbEnabled || (typeof indexedDB !== 'undefined' && typeof indexedDB?.open === 'function');
		if (useIdb) {
			idbTimingMirror.set(key, serialized);
			idbTimingPut(key, serialized);
		} else {
			localStorage.setItem(key, serialized);
		}
	} catch (_) { /* ignore storage errors on LRU touch */ }
};

const loadTimings = (key) => {
	try {
		const raw = getTimingRaw(key);
		const parsed = parseTimingEntries(raw);
		if (!parsed || parsed.version !== TIMING_CACHE_VERSION) return new Map();
		if (parsed.entries.length > 0) touchTimingEntry(key, raw);
		return new Map(parsed.entries);
	} catch (_) {
		return new Map();
	}
};

const loadLegacyTimings = (songId, currentKey, jobsByIndex) => {
	const map = new Map();
	const keys = [];
	const isValidLegacyRow = (job, row) => (
		Boolean(job)
		&& Array.isArray(row)
		&& row.length > 0
		&& Number.isFinite(Number(row[0]?.start_ms))
		&& Math.abs(Number(row[0].start_ms) - job.start) <= 3000
		&& row.every((s) => Number.isFinite(Number(s?.end_char)) && Number(s.end_char) <= job.text.length)
	);
	const mergeEntries = (entries) => {
		if (!Array.isArray(entries)) return;
		for (const pair of entries) {
			if (!Array.isArray(pair) || pair.length < 2) continue;
			const [idx, row] = pair;
			if (map.has(idx)) continue;
			const job = jobsByIndex.get(idx);
			if (isValidLegacyRow(job, row)) map.set(idx, row);
		}
	};

	// Scan previous timing-v* keys for the same songId (highest version first, exact hash first)
	try {
		const currentSuffix = currentKey.slice(timingPrefix.length);
		const prefixRe = new RegExp('^' + STORAGE_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + 'timing-v(\\d+)-' + String(songId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '-');
		const candidates = [];
		const allEntries = getAllTimingEntries();
		for (const [k, raw] of allEntries.entries()) {
			if (k.startsWith(timingPrefix)) continue;
			const m = k.match(prefixRe);
			if (!m) continue;
			const ver = Number(m[1]) || 0;
			const suffix = k.slice((STORAGE_PREFIX + 'timing-v' + m[1] + '-').length);
			candidates.push({ key: k, ver, exact: suffix === currentSuffix ? 1 : 0, raw });
			keys.push(k);
		}
		candidates.sort((a, b) => (b.ver - a.ver) || (b.exact - a.exact));
		for (const item of candidates) {
			try {
				const parsed = parseTimingEntries(item.raw);
				if (parsed) mergeEntries(parsed.entries);
			} catch (_) { /* ignore damaged legacy entry */ }
		}
	} catch (_) { /* ignore storage enumeration errors */ }

	return { map, keys };
};

const loadCurrentVersionTimingsByTime = (songId, excludeKey, jobs) => {
	const matched = new Map();
	if (!songId || !Array.isArray(jobs) || !jobs.length) return matched;
	const songPrefix = `${timingPrefix}${songId}-`;
	const isCompatibleRow = (job, row) => (
		Boolean(job)
		&& Array.isArray(row)
		&& row.length > 0
		&& Number.isFinite(Number(row[0]?.start_ms))
		&& Math.abs(Number(row[0].start_ms) - job.start) <= 1200
		&& row.every((s) => Number.isFinite(Number(s?.end_char)) && Number(s.end_char) <= job.text.length)
	);
	try {
		const allEntries = getAllTimingEntries();
		const keys = [];
		for (const k of allEntries.keys()) {
			if (k !== excludeKey && k.startsWith(songPrefix)) keys.push(k);
		}
		for (const k of keys) {
			try {
				const raw = allEntries.get(k);
				const parsed = parseTimingEntries(raw);
				if (!parsed || parsed.version !== TIMING_CACHE_VERSION) continue;
				let hit = false;
				for (const pair of parsed.entries) {
					if (!Array.isArray(pair) || pair.length < 2) continue;
					const row = pair[1];
					if (!Array.isArray(row) || !row.length || !Number.isFinite(Number(row[0]?.start_ms))) continue;
					const rowStart = Number(row[0].start_ms);
					let bestJob = null;
					let bestDiff = Infinity;
					for (const job of jobs) {
						if (matched.has(job.idx)) continue;
						const diff = Math.abs(rowStart - job.start);
						if (diff <= 1200 && diff < bestDiff && isCompatibleRow(job, row)) {
							bestDiff = diff;
							bestJob = job;
						}
					}
					if (bestJob) {
						matched.set(bestJob.idx, row);
						hit = true;
					}
				}
				if (hit) touchTimingEntry(k, raw);
			} catch (_) { /* ignore damaged entry */ }
		}
	} catch (_) { /* ignore storage enumeration errors */ }
	return matched;
};

const isLegacyTimingKey = (key) => !key.startsWith(timingPrefix);

const getCacheStats = () => {
	let current = 0;
	let legacy = 0;
	let online = 0;
	let local = 0;
	let totalLines = 0;
	let totalBytes = 0;
	try {
		for (const [k, rawVal] of getAllTimingEntries().entries()) {
			const raw = rawVal || '';
			totalBytes += raw.length;
			const parsed = parseTimingEntries(raw);
			const entries = parsed?.entries || [];
			totalLines += entries.length;
			const isLegacy = isLegacyTimingKey(k, parsed);
			if (isLegacy) {
				legacy += 1;
			} else {
				current += 1;
			}
			let rawObj = null;
			try { rawObj = JSON.parse(raw); } catch (_) {}
			if (rawObj && typeof rawObj === 'object' && rawObj.mode === 'local') {
				local += 1;
			} else {
				online += 1;
			}
		}
	} catch (_) { /* ignore storage enumeration errors */ }
	return {
		current,
		legacy,
		online,
		local,
		totalSongs: current + legacy,
		totalLines,
		totalBytes,
	};
};

const listCachedSongs = () => {
	const songs = [];
	const keyIdRe = new RegExp('^' + STORAGE_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + 'timing-v\\d+-([^-]+)-');
	try {
		for (const [k, raw] of getAllTimingEntries().entries()) {
			if (!raw) continue;
			let parsed = null;
			try { parsed = JSON.parse(raw); } catch (_) {}
			const meta = parseTimingEntries(raw);
			const entries = meta?.entries || (Array.isArray(parsed) ? parsed : []);
			const idMatch = k.match(keyIdRe);
			const songId = String((parsed && typeof parsed === 'object' ? parsed.songId : '') || (idMatch ? idMatch[1] : '') || '');
			const updatedMs = Number(parsed && typeof parsed === 'object' ? parsed.updatedAt : 0) || 0;
			const updatedTs = updatedMs > 1e12 ? Math.floor(updatedMs / 1000) : Math.floor(updatedMs);
			const alignedLines = entries.length;
			const totalLines = Math.max(Number(parsed && typeof parsed === 'object' ? parsed.totalLines : 0) || 0, alignedLines);
			songs.push({
				songKey: k,
				songId,
				songName: String((parsed && typeof parsed === 'object' ? parsed.songName : '') || (songId ? `歌曲 ${songId}` : k)),
				artist: String((parsed && typeof parsed === 'object' ? parsed.artist : '') || ''),
				mode: (parsed && typeof parsed === 'object' && parsed.mode === 'local') ? 'local' : 'online',
				lang: String((parsed && typeof parsed === 'object' ? parsed.lang : '') || 'auto'),
				alignVersion: String((meta?.alignVersion || (parsed && typeof parsed === 'object' ? parsed.alignVersion : '')) || ''),
				isLegacy: isLegacyTimingKey(k, meta),
				alignedLines,
				totalLines,
				updatedTs,
				bytes: raw.length,
			});
		}
	} catch (_) { /* ignore storage enumeration errors */ }
	songs.sort((a, b) => (b.updatedTs || 0) - (a.updatedTs || 0));
	return songs;
};

const deleteCachedSong = (songKey) => {
	const key = String(songKey ?? '');
	if (!key || !key.startsWith(STORAGE_PREFIX + 'timing-')) return false;
	const raw = getTimingRaw(key);
	if (raw === null || raw === undefined) return false;
	removeTimingKeyEverywhere(key);
	songYrcCache.clear();
	emitLyricAlignerEvent(LA_EVENTS.CACHE_CLEARED, {
		scope: 'keys',
		keys: [key],
		shouldReloadLyrics: true,
	});
	return true;
};

const clearLegacyCache = () => {
	let removed = 0;
	try {
		for (const [k, raw] of getAllTimingEntries().entries()) {
			const parsed = parseTimingEntries(raw);
			if (isLegacyTimingKey(k, parsed)) {
				removeTimingKeyEverywhere(k);
				removed += 1;
			}
		}
	} catch (_) { /* ignore storage errors */ }
	if (removed > 0) {
		emitLyricAlignerEvent(LA_EVENTS.CACHE_CLEARED, {
			scope: 'legacy',
			removed,
			shouldReloadLyrics: true,
		});
	}
	return removed;
};

const clearCacheByCategory = (category) => {
	const cat = String(category ?? 'all').trim();
	if (cat === 'legacy') return clearLegacyCache();
	if (cat !== 'online' && cat !== 'local' && cat !== 'all') return 0;

	let removed = 0;
	try {
		for (const [k, raw] of getAllTimingEntries().entries()) {
			if (cat === 'all') {
				removeTimingKeyEverywhere(k);
				removed += 1;
				continue;
			}
			let parsed = null;
			try { parsed = JSON.parse(raw || ''); } catch (_) {}
			const mode = (parsed && typeof parsed === 'object' && parsed.mode === 'local') ? 'local' : 'online';
			if (mode === cat) {
				removeTimingKeyEverywhere(k);
				removed += 1;
			}
		}
	} catch (_) { /* ignore storage errors */ }

	if (cat === 'all' || cat === 'local') {
		songYrcCache.clear();
	}
	if (removed > 0 || cat === 'all') {
		emitLyricAlignerEvent(LA_EVENTS.CACHE_CLEARED, {
			scope: cat,
			removed,
			shouldReloadLyrics: true,
		});
	}
	return removed;
};

module.exports = {
	timingKey,
	saveTimings,
	parseTimingEntries,
	loadTimings,
	loadLegacyTimings,
	loadCurrentVersionTimingsByTime,
	isLegacyTimingKey,
	getCacheStats,
	listCachedSongs,
	deleteCachedSong,
	clearLegacyCache,
	clearCacheByCategory,
	clearAllTimingStorage,
	trimTimingCacheToLimit,
	waitForTimingCacheReady,
};
