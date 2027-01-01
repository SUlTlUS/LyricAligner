'use strict';

const { getStore } = require('../config');
const { MISS_CACHE_TTL_MS } = require('./amll');

// --- Clean-room MIT Kugou KRC & QQ Music QRC cross-platform word-by-word fallback ---
const EXTERNAL_PLATFORM_TIMEOUT_MS = 4500;
const EXTERNAL_PLATFORM_CACHE_MAX = 120;
const externalPlatformCache = new Map();
const externalPlatformInFlight = new Map();

const getExternalPlatformCacheEntry = (key) => {
	if (!key || !externalPlatformCache.has(key)) return { hit: false, value: null };
	const entry = externalPlatformCache.get(key);
	if (entry && entry.expiresAt > 0 && Date.now() >= entry.expiresAt) {
		externalPlatformCache.delete(key);
		return { hit: false, value: null };
	}
	return { hit: true, value: entry ? entry.value : null };
};

const setExternalPlatformCache = (key, value) => {
	if (!key) return;
	if (externalPlatformCache.has(key)) externalPlatformCache.delete(key);
	externalPlatformCache.set(key, {
		value,
		expiresAt: value ? 0 : Date.now() + MISS_CACHE_TTL_MS,
	});
	while (externalPlatformCache.size > EXTERNAL_PLATFORM_CACHE_MAX) {
		const oldest = externalPlatformCache.keys().next().value;
		externalPlatformCache.delete(oldest);
	}
};

const hexToBytes = (hex) => {
	const clean = String(hex ?? '').replace(/\s+/g, '');
	if (!clean || clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) {
		throw new Error('invalid hex');
	}
	const out = new Uint8Array(clean.length / 2);
	for (let i = 0; i < out.length; i++) {
		out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
	}
	return out;
};

const bytesToHex = (bytes) => {
	let s = '';
	for (let i = 0; i < bytes.length; i++) {
		s += bytes[i].toString(16).padStart(2, '0');
	}
	return s;
};

const decodeUtf8Bytes = (bytes) => {
	if (typeof TextDecoder === 'function') {
		return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
	}
	let bin = '';
	for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
	return decodeURIComponent(escape(bin));
};

const inflateZlib = async (bytes) => {
	if (typeof DecompressionStream === 'function') {
		const stream = new DecompressionStream('deflate');
		const writer = stream.writable.getWriter();
		writer.write(bytes).catch(() => {});
		writer.close().catch(() => {});
		const reader = stream.readable.getReader();
		const chunks = [];
		let total = 0;
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (value && value.byteLength) {
					chunks.push(value);
					total += value.byteLength;
				}
			}
		} catch (err) {
			// 3DES/ECB zero-padded blocks (e.g. QQ QRC) leave 1-7 trailing bytes after zlib EOS.
			if (total === 0 || !/trailing junk|extra data/i.test(String(err?.message || err?.code || ''))) {
				throw err;
			}
		}
		const out = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			out.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return decodeUtf8Bytes(out);
	}
	throw new Error('DecompressionStream unavailable');
};

// Reuse formatLrcTimestamp(ms) -> "[mm:ss.mmm]" defined above for AMLL TTML parsing.

// Standard KRC 16-byte XOR key

const normalizeMatchText = (s) => String(s ?? '')
	.toLowerCase()
	.replace(/[\u3000\s]+/g, ' ')
	.replace(/[()（）【】\[\]「」『』·\-—_.,!?;:'"’‘“”]/g, ' ')
	.replace(/\s+/g, ' ')
	.trim();

const VERSION_TAG_RE = /\b(live|remix|dj|instrumental|karaoke|cover|demo|acoustic|inst)\b|伴奏|现场|翻唱/i;

const scoreExternalTrackCandidate = (query, candidate) => {
	const qTitle = normalizeMatchText(query?.title);
	const cTitle = normalizeMatchText(candidate?.title);
	if (!qTitle || !cTitle) return 0;

	const qDur = Number(query?.durationMs) || 0;
	const cDur = Number(candidate?.durationMs) || 0;
	if (qDur > 0 && cDur > 0 && Math.abs(qDur - cDur) > 10000) return 0;

	let score = 0;
	if (cTitle === qTitle) {
		score += 60;
	} else if (cTitle.includes(qTitle) || qTitle.includes(cTitle)) {
		score += 35;
	} else {
		return 0;
	}

	const qArtists = (Array.isArray(query?.artists) ? query.artists : [query?.artist])
		.map((a) => normalizeMatchText(a))
		.filter(Boolean);
	const cArtists = (Array.isArray(candidate?.artists) ? candidate.artists : [candidate?.artist])
		.map((a) => normalizeMatchText(a))
		.filter(Boolean);
	if (qArtists.length > 0 && cArtists.length > 0) {
		const cJoined = cArtists.join(' ');
		const hit = qArtists.some((qa) => cArtists.some((ca) => ca === qa || ca.includes(qa) || qa.includes(ca)) || cJoined.includes(qa));
		if (hit) score += 25;
	} else if (qArtists.length === 0) {
		score += 10;
	}

	if (qDur > 0 && cDur > 0) {
		const diff = Math.abs(qDur - cDur);
		if (diff <= 2000) score += 15;
		else if (diff <= 5000) score += 8;
	}

	const qTag = VERSION_TAG_RE.test(String(query?.title ?? ''));
	const cTag = VERSION_TAG_RE.test(String(candidate?.title ?? ''));
	if (qTag !== cTag) score -= 25;

	return Math.max(0, score);
};

const getTrackMetaForFallback = (songId, rawLyrics) => {
	const playing = getStore()?.getState?.()?.playing;
	const track = playing?.curPlaying?.track
		|| playing?.curPlaying?.mainSong
		|| playing?.curPlaying?.localTrack
		|| playing?.curTrack
		|| playing?.originFromTrack?.track
		|| playing?.originFromTrack
		|| null;
	const localTrack = playing?.curPlaying?.localTrack || null;
	const candidateIds = [
		playing?.resourceTrackId,
		playing?.onlineResourceId,
		playing?.curPlaying?.track?.id,
		playing?.curPlaying?.id,
		playing?.curPlaying?.localTrack?.id,
		playing?.originFromTrack?.lrcid,
		playing?.originFromTrack?.track?.tid,
		playing?.originFromTrack?.track?.id,
		playing?.curTrack?.id,
		track?.id,
	].map((v) => String(v ?? '').trim()).filter(Boolean);
	const songIdStr = String(songId ?? '').trim();
	const idMatches = !songIdStr || candidateIds.length === 0 || candidateIds.includes(songIdStr);

	const rawTitle = String(
		(idMatches ? (track?.name || track?.title || localTrack?.title || localTrack?.name || playing?.resourceName || playing?.title) : '')
		|| rawLyrics?.songName
		|| rawLyrics?.title
		|| ''
	).trim();
	const title = rawTitle.replace(/\.(mp3|flac|wav|m4a|ogg|aac|opus|wma|ncm)$/i, '').trim();

	const extractArtistsFrom = (obj) => {
		if (!obj) return [];
		if (Array.isArray(obj.artists)) {
			return obj.artists.map((a) => (typeof a === 'string' ? a : (a?.name || ''))).filter(Boolean);
		}
		if (Array.isArray(obj.ar)) {
			return obj.ar.map((a) => a?.name || '').filter(Boolean);
		}
		if (Array.isArray(obj.singers)) {
			return obj.singers.map((a) => (typeof a === 'string' ? a : (a?.name || ''))).filter(Boolean);
		}
		if (typeof obj.artist === 'string' && obj.artist.trim()) {
			return obj.artist.split(/[\/、,，]+/).map((s) => s.trim()).filter(Boolean);
		}
		return [];
	};

	let artists = [];
	if (idMatches) {
		artists = extractArtistsFrom(track);
		if (!artists.length && localTrack && localTrack !== track) {
			artists = extractArtistsFrom(localTrack);
		}
	}
	if (!artists.length && Array.isArray(rawLyrics?.artists)) {
		artists = rawLyrics.artists.map((a) => String(a || '').trim()).filter(Boolean);
	}
	const msCandidate = idMatches
		? (track?.duration || track?.dt || localTrack?.duration || localTrack?.dt || playing?.resourceDuration || 0)
		: 0;
	const fallbackDur = Number(msCandidate) > 0
		? Number(msCandidate)
		: (Number(rawLyrics?.durationMs) > 0
			? Number(rawLyrics.durationMs)
			: (idMatches ? (Number(playing?.duration) || 0) : 0));
	const durationMs = fallbackDur > 0 && fallbackDur < 10000 ? fallbackDur * 1000 : fallbackDur;
	return { title, artists, durationMs };
};

const makeExternalCacheKey = (platform, meta) => {
	const t = normalizeMatchText(meta?.title);
	if (!t) return '';
	const a = (Array.isArray(meta?.artists) ? meta.artists : [meta?.artist])
		.map((x) => normalizeMatchText(x)).filter(Boolean).sort().join(',');
	const d = Math.round((Number(meta?.durationMs) || 0) / 1000);
	return `${platform}:${t}|${a}|${d}`;
};

const fetchWithTimeout = async (fn, url, init, signal, timeoutMs) => {
	const controller = typeof AbortController === 'function' ? new AbortController() : null;
	const onAbort = () => controller?.abort();
	if (controller && signal) {
		if (signal.aborted) controller.abort();
		else signal.addEventListener('abort', onAbort, { once: true });
	}
	const timer = (controller && typeof setTimeout === 'function')
		? setTimeout(() => controller.abort(), timeoutMs)
		: null;
	try {
		return await fn(url, controller ? { ...(init || {}), signal: controller.signal } : init);
	} finally {
		if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
		signal?.removeEventListener?.('abort', onAbort);
	}
};


module.exports = {
	EXTERNAL_PLATFORM_TIMEOUT_MS,
	EXTERNAL_PLATFORM_CACHE_MAX,
	externalPlatformCache,
	externalPlatformInFlight,
	getExternalPlatformCacheEntry,
	setExternalPlatformCache,
	hexToBytes,
	bytesToHex,
	decodeUtf8Bytes,
	inflateZlib,
	normalizeMatchText,
	scoreExternalTrackCandidate,
	getTrackMetaForFallback,
	makeExternalCacheKey,
	fetchWithTimeout,
};
