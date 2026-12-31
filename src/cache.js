'use strict';

const {
	STORAGE_PREFIX,
	MAX_SONG_YRC_CACHE,
	PLUGIN_VERSION,
	TIMING_CACHE_VERSION,
	timingPrefix,
	LA_EVENTS,
	songYrcCache,
	emitLyricAlignerEvent,
} = require('./config');

const timingKey = (songId, fingerprint) => {
	let h = 2166136261;
	for (let i = 0; i < fingerprint.length; i++) h = Math.imul(h ^ fingerprint.charCodeAt(i), 16777619);
	return timingPrefix + songId + '-' + (h >>> 0);
};

const saveTimings = (key, aligned, legacyKeys = [], meta = null) => {
	try {
		const keys = Object.keys(localStorage).filter(k => k.startsWith(timingPrefix) && k !== key);
		while (keys.length >= MAX_SONG_YRC_CACHE) localStorage.removeItem(keys.shift());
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
		localStorage.setItem(key, JSON.stringify(envelope));
		for (const oldKey of legacyKeys) {
			if (oldKey && oldKey !== key) localStorage.removeItem(oldKey);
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

const loadTimings = (key) => {
	try {
		const parsed = parseTimingEntries(localStorage.getItem(key));
		if (!parsed || parsed.version !== TIMING_CACHE_VERSION) return new Map();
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
		for (const k of Object.keys(localStorage)) {
			if (k.startsWith(timingPrefix)) continue;
			const m = k.match(prefixRe);
			if (!m) continue;
			const ver = Number(m[1]) || 0;
			const suffix = k.slice((STORAGE_PREFIX + 'timing-v' + m[1] + '-').length);
			candidates.push({ key: k, ver, exact: suffix === currentSuffix ? 1 : 0 });
			keys.push(k);
		}
		candidates.sort((a, b) => (b.ver - a.ver) || (b.exact - a.exact));
		for (const item of candidates) {
			try {
				const parsed = parseTimingEntries(localStorage.getItem(item.key));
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
		const keys = [];
		for (const k of Object.keys(localStorage)) {
			if (k !== excludeKey && k.startsWith(songPrefix)) keys.push(k);
		}
		for (const k of keys) {
			try {
				const parsed = parseTimingEntries(localStorage.getItem(k));
				if (!parsed || parsed.version !== TIMING_CACHE_VERSION) continue;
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
					if (bestJob) matched.set(bestJob.idx, row);
				}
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
		for (const k of Object.keys(localStorage)) {
			if (!k.startsWith(STORAGE_PREFIX + 'timing-')) continue;
			const raw = localStorage.getItem(k) || '';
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
		for (const k of Object.keys(localStorage)) {
			if (!k.startsWith(STORAGE_PREFIX + 'timing-')) continue;
			const raw = localStorage.getItem(k);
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
	try {
		if (localStorage.getItem(key) === null) return false;
		localStorage.removeItem(key);
	} catch (_) {
		return false;
	}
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
		for (const k of Object.keys(localStorage)) {
			if (!k.startsWith(STORAGE_PREFIX + 'timing-')) continue;
			const parsed = parseTimingEntries(localStorage.getItem(k));
			if (isLegacyTimingKey(k, parsed)) {
				localStorage.removeItem(k);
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
		for (const k of Object.keys(localStorage)) {
			if (!k.startsWith(STORAGE_PREFIX + 'timing-')) continue;
			if (cat === 'all') {
				localStorage.removeItem(k);
				removed += 1;
				continue;
			}
			const raw = localStorage.getItem(k);
			let parsed = null;
			try { parsed = JSON.parse(raw || ''); } catch (_) {}
			const mode = (parsed && typeof parsed === 'object' && parsed.mode === 'local') ? 'local' : 'online';
			if (mode === cat) {
				localStorage.removeItem(k);
				removed += 1;
			}
		}
	} catch (_) { /* ignore storage errors */ }

	if (cat === 'all') {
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
};
