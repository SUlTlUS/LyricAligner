'use strict';

const { crossPlatformEnabled } = require('../config');
const { decodeBase64Bytes } = require('../phoneme-tables');
const { formatWordText } = require('../lyric-utils');
const { formatLrcTimestamp } = require('./amll');
const {
	EXTERNAL_PLATFORM_TIMEOUT_MS,
	externalPlatformInFlight,
	getExternalPlatformCacheEntry,
	setExternalPlatformCache,
	decodeUtf8Bytes,
	inflateZlib,
	scoreExternalTrackCandidate,
	makeExternalCacheKey,
	fetchWithTimeout,
} = require('./external-common');

const KRC_XOR_KEY = new Uint8Array([
	64, 71, 97, 119, 94, 50, 116, 71,
	81, 54, 49, 45, 206, 210, 110, 105,
]);

const decryptKrcBytes = async (rawBytes) => {
	const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes || 0);
	if (bytes.length <= 4) throw new Error('krc too short');
	if (bytes[0] !== 0x6b || bytes[1] !== 0x72 || bytes[2] !== 0x63 || bytes[3] !== 0x31) {
		throw new Error('invalid krc header');
	}
	const payload = new Uint8Array(bytes.length - 4);
	for (let i = 0; i < payload.length; i++) {
		payload[i] = bytes[i + 4] ^ KRC_XOR_KEY[i & 15];
	}
	return inflateZlib(payload);
};

const parseKrcToYrcPayload = (krcText) => {
	const text = String(krcText ?? '').replace(/^\uFEFF/, '');
	if (!text.trim()) return null;
	const lines = text.split(/\r?\n/);
	const yrcLines = [];
	const lrcLines = [];
	const lineStarts = [];
	const langHeaders = [];
	let tlyric = null;
	let romalrc = null;

	for (const rawLine of lines) {
		const line = rawLine.trim();
		if (!line) continue;
		const langMatch = line.match(/^\[language:([^\]]+)\]$/i);
		if (langMatch) {
			langHeaders.push(langMatch[1].trim());
			continue;
		}
		const headMatch = line.match(/^\[(\d+),(\d+)\](.*)$/);
		if (!headMatch) continue;
		const lineStart = Number(headMatch[1]);
		const lineDur = Math.max(0, Number(headMatch[2]));
		const body = headMatch[3] || '';
		if (!Number.isFinite(lineStart) || !body) continue;

		const wordRe = /<(\d+),(\d+),\d+>([^<]*)/g;
		let m;
		const yrcTokens = [];
		let plainText = '';
		while ((m = wordRe.exec(body)) !== null) {
			const wOff = Number(m[1]);
			const wDur = Math.max(0, Number(m[2]));
			const wText = m[3];
			if (!wText) continue;
			const absStart = lineStart + (Number.isFinite(wOff) ? wOff : 0);
			yrcTokens.push(`(${absStart},${wDur},0)${formatWordText(wText)}`);
			plainText += wText;
		}
		if (yrcTokens.length === 0) continue;
		lineStarts.push(lineStart);
		yrcLines.push(`[${lineStart},${lineDur}]${yrcTokens.join('')}`);
		if (plainText.trim()) {
			lrcLines.push(`${formatLrcTimestamp(lineStart)}${plainText}`);
		}
	}

	if (yrcLines.length === 0) return null;

	// Parse [language:...] after lineStarts is complete (real KRC puts it in the header before lyrics).
	for (const b64 of langHeaders) {
		try {
			const jsonStr = decodeUtf8Bytes(decodeBase64Bytes(b64));
			const langObj = JSON.parse(jsonStr);
			const items = Array.isArray(langObj?.content) ? langObj.content : [];
			for (const item of items) {
				const rows = Array.isArray(item?.lyricContent) ? item.lyricContent : [];
				if (!rows.length) continue;
				const itemType = Number(item?.type);
				const built = [];
				for (let i = 0; i < rows.length; i++) {
					const cells = Array.isArray(rows[i]) ? rows[i] : [rows[i]];
					const joined = cells.map((c) => String(c ?? '')).join('');
					const txt = itemType === 0 ? joined.replace(/\s+/g, ' ').trim() : joined.trim();
					if (!txt || i >= lineStarts.length) continue;
					built.push(`${formatLrcTimestamp(lineStarts[i])}${txt}`);
				}
				if (built.length > 0) {
					if (itemType === 1 && !tlyric) tlyric = { version: 1, lyric: built.join('\n') };
					else if (itemType === 0 && !romalrc) romalrc = { version: 1, lyric: built.join('\n') };
				}
			}
		} catch (_) {}
	}

	return {
		yrc: { version: 1, lyric: yrcLines.join('\n') },
		...(lrcLines.length > 0 ? { lrc: { version: 1, lyric: lrcLines.join('\n') } } : {}),
		...(tlyric ? { tlyric } : {}),
		...(romalrc ? { romalrc } : {}),
		source: { name: '酷狗 KRC', externalAligner: true },
	};
};

// Clean-room MIT QQ Music QRC custom DES/3DES (ECB) matching wangqr/QQMusicDES quirks:
// 1) 32-bit word byte-swap (BITNUM), 2) sbox2[23]=15 and sbox4[53]=10,
// 3) D-half PC-2 offset by +1 (bitPos 28 reads 0), 4) D(K3)->E(K2)->D(K1) / E(K1)->D(K2)->E(K3).

const fetchKugouKrcLyrics = async (meta, { signal, fetchImpl, timeoutMs = EXTERNAL_PLATFORM_TIMEOUT_MS } = {}) => {
	const fn = fetchImpl || (typeof fetch === 'function' ? fetch : null);
	const title = String(meta?.title ?? '').trim();
	if (!title || !fn) return null;
	const cacheKey = makeExternalCacheKey('kugou', meta);
	const cached = cacheKey ? getExternalPlatformCacheEntry(cacheKey) : { hit: false, value: null };
	if (cached.hit) return cached.value;
	if (cacheKey && externalPlatformInFlight.has(cacheKey)) return externalPlatformInFlight.get(cacheKey);

	const job = (async () => {
		try {
			const artists = Array.isArray(meta?.artists) ? meta.artists.filter(Boolean) : [];
			const primaryKeyword = artists[0] ? `${artists[0]} - ${title}` : title;
			const durMs = Number(meta?.durationMs) || 0;
			const queryKugou = async (kw) => {
				const searchUrl = `https://lyrics.kugou.com/search?ver=1&man=yes&client=pc&keyword=${encodeURIComponent(kw)}${durMs > 0 ? `&duration=${Math.round(durMs)}` : ''}`;
				const searchRes = await fetchWithTimeout(fn, searchUrl, { method: 'GET' }, signal, timeoutMs);
				if (!searchRes?.ok) return [];
				const searchJson = await searchRes.json();
				return Array.isArray(searchJson?.candidates) ? searchJson.candidates : [];
			};
			let candidates = await queryKugou(primaryKeyword);
			if (candidates.length === 0 && artists[0]) {
				candidates = await queryKugou(title);
			}
			let best = null;
			let bestScore = 0;
			for (const c of candidates) {
				const s = scoreExternalTrackCandidate(meta, {
					title: c?.song || '',
					artist: c?.singer || '',
					durationMs: Number(c?.duration) || 0,
				});
				if (s > bestScore) {
					bestScore = s;
					best = c;
				}
			}
			if (!best || bestScore < 45 || !best.id || !best.accesskey) {
				setExternalPlatformCache(cacheKey, null);
				return null;
			}
			const dlUrl = `https://lyrics.kugou.com/download?ver=1&client=pc&id=${encodeURIComponent(best.id)}&accesskey=${encodeURIComponent(best.accesskey)}&fmt=krc&charset=utf8`;
			const dlRes = await fetchWithTimeout(fn, dlUrl, { method: 'GET' }, signal, timeoutMs);
			if (!dlRes?.ok) return null;
			const dlJson = await dlRes.json();
			if (!dlJson?.content) {
				setExternalPlatformCache(cacheKey, null);
				return null;
			}
			const krcText = await decryptKrcBytes(decodeBase64Bytes(String(dlJson.content).trim()));
			const payload = parseKrcToYrcPayload(krcText);
			if (payload) payload.matchScore = bestScore;
			setExternalPlatformCache(cacheKey, payload);
			return payload;
		} catch (_) {
			if (signal?.aborted) return null;
			return null;
		}
	})();

	if (cacheKey) externalPlatformInFlight.set(cacheKey, job);
	try {
		return await job;
	} finally {
		if (cacheKey) externalPlatformInFlight.delete(cacheKey);
	}
};


module.exports = {
	decryptKrcBytes,
	parseKrcToYrcPayload,
	fetchKugouKrcLyrics,
};
