'use strict';

const { crossPlatformEnabled } = require('../config');
const { formatWordText } = require('../lyric-utils');
const {
	XML_ENTITY_MAP,
	formatLrcTimestamp,
} = require('./amll');
const {
	EXTERNAL_PLATFORM_TIMEOUT_MS,
	externalPlatformInFlight,
	getExternalPlatformCacheEntry,
	setExternalPlatformCache,
	hexToBytes,
	decodeUtf8Bytes,
	inflateZlib,
	scoreExternalTrackCandidate,
	makeExternalCacheKey,
	fetchWithTimeout,
} = require('./external-common');

const DES_IP = [
	58,50,42,34,26,18,10,2, 60,52,44,36,28,20,12,4,
	62,54,46,38,30,22,14,6, 64,56,48,40,32,24,16,8,
	57,49,41,33,25,17,9,1,  59,51,43,35,27,19,11,3,
	61,53,45,37,29,21,13,5, 63,55,47,39,31,23,15,7,
];
const DES_FP = [
	40,8,48,16,56,24,64,32, 39,7,47,15,55,23,63,31,
	38,6,46,14,54,22,62,30, 37,5,45,13,53,21,61,29,
	36,4,44,12,52,20,60,28, 35,3,43,11,51,19,59,27,
	34,2,42,10,50,18,58,26, 33,1,41,9,49,17,57,25,
];
const DES_E = [
	32,1,2,3,4,5,    4,5,6,7,8,9,     8,9,10,11,12,13,  12,13,14,15,16,17,
	16,17,18,19,20,21, 20,21,22,23,24,25, 24,25,26,27,28,29, 28,29,30,31,32,1,
];
const DES_P = [
	16,7,20,21, 29,12,28,17, 1,15,23,26, 5,18,31,10,
	2,8,24,14,  32,27,3,9,   19,13,30,6, 22,11,4,25,
];
const DES_PC1 = [
	57,49,41,33,25,17,9,  1,58,50,42,34,26,18,
	10,2,59,51,43,35,27,  19,11,3,60,52,44,36,
	63,55,47,39,31,23,15, 7,62,54,46,38,30,22,
	14,6,61,53,45,37,29,  21,13,5,28,20,12,4,
];
const DES_PC2_QQ = [
	14,17,11,24,1,5,  3,28,15,6,21,10,
	23,19,12,4,26,8,  16,7,27,20,13,2,
	42,53,32,38,48,56, 31,41,52,46,34,49,
	45,50,40,57,35,54, 47,43,51,37,30,33,
];
const DES_SHIFTS = [1,1,2,2,2,2,2,2,1,2,2,2,2,2,2,1];
const DES_SBOX = [
	[14,4,13,1,2,15,11,8,3,10,6,12,5,9,0,7, 0,15,7,4,14,2,13,1,10,6,12,11,9,5,3,8, 4,1,14,8,13,6,2,11,15,12,9,7,3,10,5,0, 15,12,8,2,4,9,1,7,5,11,3,14,10,0,6,13],
	[15,1,8,14,6,11,3,4,9,7,2,13,12,0,5,10, 3,13,4,7,15,2,8,15,12,0,1,10,6,9,11,5, 0,14,7,11,10,4,13,1,5,8,12,6,9,3,2,15, 13,8,10,1,3,15,4,2,11,6,7,12,0,5,14,9],
	[10,0,9,14,6,3,15,5,1,13,12,7,11,4,2,8, 13,7,0,9,3,4,6,10,2,8,5,14,12,11,15,1, 13,6,4,9,8,15,3,0,11,1,2,12,5,10,14,7, 1,10,13,0,6,9,8,7,4,15,14,3,11,5,2,12],
	[7,13,14,3,0,6,9,10,1,2,8,5,11,12,4,15, 13,8,11,5,6,15,0,3,4,7,2,12,1,10,14,9, 10,6,9,0,12,11,7,13,15,1,3,14,5,2,8,4, 3,15,0,6,10,10,13,8,9,4,5,11,12,7,2,14],
	[2,12,4,1,7,10,11,6,8,5,3,15,13,0,14,9, 14,11,2,12,4,7,13,1,5,0,15,10,3,9,8,6, 4,2,1,11,10,13,7,8,15,9,12,5,6,3,0,14, 11,8,12,7,1,14,2,13,6,15,0,9,10,4,5,3],
	[12,1,10,15,9,2,6,8,0,13,3,4,14,7,5,11, 10,15,4,2,7,12,9,5,6,1,13,14,0,11,3,8, 9,14,15,5,2,8,12,3,7,0,4,10,1,13,11,6, 4,3,2,12,9,5,15,10,11,14,1,7,6,0,8,13],
	[4,11,2,14,15,0,8,13,3,12,9,7,5,10,6,1, 13,0,11,7,4,9,1,10,14,3,5,12,2,15,8,6, 1,4,11,13,12,3,7,14,10,15,6,8,0,5,9,2, 6,11,13,8,1,4,10,7,9,5,0,15,14,2,3,12],
	[13,2,8,4,6,15,11,1,10,9,3,14,5,0,12,7, 1,15,13,8,10,3,7,4,12,5,6,11,0,14,9,2, 7,11,4,1,9,12,14,2,0,6,10,13,15,3,5,8, 2,1,14,7,4,10,8,13,15,12,9,0,3,5,6,11],
];

const swap32 = (bytes) => {
	const out = new Uint8Array(bytes.length);
	for (let i = 0; i < bytes.length; i += 4) {
		out[i] = bytes[i + 3];
		out[i + 1] = bytes[i + 2];
		out[i + 2] = bytes[i + 1];
		out[i + 3] = bytes[i];
	}
	return out;
};
const getBit = (bytes, pos1) => {
	const idx = pos1 - 1;
	return (bytes[idx >> 3] >> (7 - (idx & 7))) & 1;
};
const permuteBits = (srcBytes, table) => {
	const out = new Uint8Array(Math.ceil(table.length / 8));
	for (let i = 0; i < table.length; i++) {
		if (table[i] <= srcBytes.length * 8 && getBit(srcBytes, table[i])) {
			out[i >> 3] |= 1 << (7 - (i & 7));
		}
	}
	return out;
};
const desSubkeys = (key8) => {
	const k56 = permuteBits(swap32(key8), DES_PC1);
	let c = ((k56[0] << 20) | (k56[1] << 12) | (k56[2] << 4) | (k56[3] >> 4)) & 0x0fffffff;
	let d = (((k56[3] & 0x0f) << 24) | (k56[4] << 16) | (k56[5] << 8) | k56[6]) & 0x0fffffff;
	const subkeys = [];
	for (let r = 0; r < 16; r++) {
		const sh = DES_SHIFTS[r];
		c = ((c << sh) | (c >>> (28 - sh))) & 0x0fffffff;
		d = ((d << sh) | (d >>> (28 - sh))) & 0x0fffffff;
		const k48 = new Uint8Array(6);
		for (let j = 0; j < 24; j++) {
			const bitPos = DES_PC2_QQ[j] - 1;
			if ((c >>> (27 - bitPos)) & 1) k48[j >> 3] |= 1 << (7 - (j & 7));
		}
		for (let j = 24; j < 48; j++) {
			const bitPos = (DES_PC2_QQ[j] - 1) - 28;
			if (bitPos >= 0 && bitPos < 28 && ((d >>> (27 - bitPos)) & 1)) {
				k48[j >> 3] |= 1 << (7 - (j & 7));
			}
		}
		subkeys.push(k48);
	}
	return subkeys;
};
const desBlock = (block8, subkeys, decrypt) => {
	const ip = permuteBits(swap32(block8), DES_IP);
	const l = ip.slice(0, 4);
	const r = ip.slice(4, 8);
	const sOut = new Uint8Array(4);
	for (let round = 0; round < 16; round++) {
		const k = subkeys[decrypt ? 15 - round : round];
		const er = permuteBits(r, DES_E);
		for (let i = 0; i < 6; i++) er[i] ^= k[i];
		sOut.fill(0);
		for (let s = 0; s < 8; s++) {
			const bitStart = s * 6 + 1;
			const b0 = getBit(er, bitStart);
			const b1 = getBit(er, bitStart + 1);
			const b2 = getBit(er, bitStart + 2);
			const b3 = getBit(er, bitStart + 3);
			const b4 = getBit(er, bitStart + 4);
			const b5 = getBit(er, bitStart + 5);
			const row = (b0 << 1) | b5;
			const col = (b1 << 3) | (b2 << 2) | (b3 << 1) | b4;
			const val = DES_SBOX[s][row * 16 + col];
			if ((s & 1) === 0) sOut[s >> 1] |= val << 4;
			else sOut[s >> 1] |= val;
		}
		const f = permuteBits(sOut, DES_P);
		for (let i = 0; i < 4; i++) {
			const prevR = r[i];
			r[i] = l[i] ^ f[i];
			l[i] = prevR;
		}
	}
	const preFp = new Uint8Array(8);
	preFp.set(r, 0);
	preFp.set(l, 4);
	return swap32(permuteBits(preFp, DES_FP));
};

const QRC_DES_KEY_BYTES = new Uint8Array(
	Array.from('!@#)(*$%123ZXC!@!@#)(NHL', (ch) => ch.charCodeAt(0))
);
const QRC_SUBKEYS_1 = desSubkeys(QRC_DES_KEY_BYTES.slice(0, 8));
const QRC_SUBKEYS_2 = desSubkeys(QRC_DES_KEY_BYTES.slice(8, 16));
const QRC_SUBKEYS_3 = desSubkeys(QRC_DES_KEY_BYTES.slice(16, 24));

const des3QrcTransform = (bytes, decrypt) => {
	const len = bytes.length - (bytes.length % 8);
	const out = new Uint8Array(len);
	for (let i = 0; i < len; i += 8) {
		const blk = bytes.slice(i, i + 8);
		const res = decrypt
			? desBlock(desBlock(desBlock(blk, QRC_SUBKEYS_3, true), QRC_SUBKEYS_2, false), QRC_SUBKEYS_1, true)
			: desBlock(desBlock(desBlock(blk, QRC_SUBKEYS_1, false), QRC_SUBKEYS_2, true), QRC_SUBKEYS_3, false);
		out.set(res, i);
	}
	return out;
};

const decryptQrcHex = async (hexStr) => {
	const enc = hexToBytes(hexStr);
	const dec = des3QrcTransform(enc, true);
	return inflateZlib(dec);
};

const unescapeXmlEntities = (s) => String(s ?? '')
	.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
	.replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
	.replace(/&([a-zA-Z]+);/g, (m, k) => XML_ENTITY_MAP[k] ?? m);

const normalizeQqAuxLyricToLrc = (raw, { isRoma = false } = {}) => {
	let text = String(raw ?? '').replace(/^\uFEFF/, '').trim();
	if (!text) return '';
	const xmlMatch = text.match(/LyricContent="([\s\S]*?)"/);
	text = unescapeXmlEntities(xmlMatch ? xmlMatch[1] : text);
	const out = [];
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const qrcHead = line.match(/^\[(\d+),(\d+)\](.*)$/);
		if (qrcHead) {
			const lineStart = Number(qrcHead[1]);
			if (!Number.isFinite(lineStart)) continue;
			const plain = String(qrcHead[3] || '')
				.replace(/\(\d+,\d+\)/g, '')
				.replace(/\s+/g, ' ')
				.trim();
			if (!plain || plain === '//') continue;
			out.push(`${formatLrcTimestamp(lineStart)}${plain}`);
			continue;
		}
		const lrcHead = line.match(/^(\[\d{1,3}:\d{2}(?:\.\d{1,3})?\])(.*)$/);
		if (lrcHead) {
			const plain = isRoma ? lrcHead[2].replace(/\s+/g, ' ').trim() : lrcHead[2].trim();
			if (!plain || plain === '//') continue;
			out.push(`${lrcHead[1]}${plain}`);
		}
	}
	return out.join('\n');
};

const parseQrcToYrcPayload = (qrcRaw, { transText = '', romaText = '' } = {}) => {
	let text = String(qrcRaw ?? '').replace(/^\uFEFF/, '');
	if (!text.trim()) return null;
	const xmlMatch = text.match(/LyricContent="([\s\S]*?)"/);
	if (xmlMatch) {
		text = unescapeXmlEntities(xmlMatch[1]);
	}
	const yrcLines = [];
	const lrcLines = [];
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		const head = line.match(/^\[(\d+),(\d+)\](.*)$/);
		if (!head) continue;
		const lineStart = Number(head[1]);
		const lineDur = Math.max(0, Number(head[2]));
		const body = head[3] || '';
		if (!Number.isFinite(lineStart) || !body) continue;

		const wordRe = /([\s\S]*?)\((\d+),(\d+)\)/g;
		let m;
		const yrcTokens = [];
		let plainText = '';
		while ((m = wordRe.exec(body)) !== null) {
			const wText = m[1];
			const wStart = Number(m[2]);
			const wDur = Math.max(0, Number(m[3]));
			if (!wText) continue;
			yrcTokens.push(`(${wStart},${wDur},0)${formatWordText(wText)}`);
			plainText += wText;
		}
		if (yrcTokens.length === 0) continue;
		yrcLines.push(`[${lineStart},${lineDur}]${yrcTokens.join('')}`);
		if (plainText.trim()) {
			lrcLines.push(`${formatLrcTimestamp(lineStart)}${plainText}`);
		}
	}
	if (yrcLines.length === 0) return null;
	const cleanTrans = normalizeQqAuxLyricToLrc(transText, { isRoma: false });
	const cleanRoma = normalizeQqAuxLyricToLrc(romaText, { isRoma: true });
	return {
		yrc: { version: 1, lyric: yrcLines.join('\n') },
		...(lrcLines.length > 0 ? { lrc: { version: 1, lyric: lrcLines.join('\n') } } : {}),
		...(cleanTrans ? { tlyric: { version: 1, lyric: cleanTrans } } : {}),
		...(cleanRoma ? { romalrc: { version: 1, lyric: cleanRoma } } : {}),
		source: { name: 'QQ QRC', externalAligner: true },
	};
};


const decodeOptionalQqExtraText = async (raw) => {
	const s = String(raw ?? '').trim();
	if (!s) return '';
	if (s.includes('[0')) return s;
	if (/^[0-9a-fA-F]{16,}$/.test(s) && s.length % 16 === 0) {
		try { return await decryptQrcHex(s); } catch (_) {}
	}
	try {
		return decodeUtf8Bytes(decodeBase64Bytes(s));
	} catch (_) {
		return '';
	}
};

const fetchQqQrcLyrics = async (meta, { signal, fetchImpl, timeoutMs = EXTERNAL_PLATFORM_TIMEOUT_MS } = {}) => {
	const fn = fetchImpl || (typeof fetch === 'function' ? fetch : null);
	const title = String(meta?.title ?? '').trim();
	if (!title || !fn) return null;
	const cacheKey = makeExternalCacheKey('qq', meta);
	const cached = cacheKey ? getExternalPlatformCacheEntry(cacheKey) : { hit: false, value: null };
	if (cached.hit) return cached.value;
	if (cacheKey && externalPlatformInFlight.has(cacheKey)) return externalPlatformInFlight.get(cacheKey);

	const job = (async () => {
		try {
			const artists = Array.isArray(meta?.artists) ? meta.artists.filter(Boolean) : [];
			const query = [title, artists[0] || ''].filter(Boolean).join(' ').trim();
			const searchBody = {
				comm: { ct: '19', cv: '1859', uin: '0' },
				req: {
					method: 'DoSearchForQQMusicDesktop',
					module: 'music.search.SearchCgiService',
					param: { grp: 1, num_per_page: 5, page_num: 1, query, search_type: 0 },
				},
			};
			const searchRes = await fetchWithTimeout(
				fn,
				'https://u.y.qq.com/cgi-bin/musicu.fcg',
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json; charset=utf-8' },
					body: JSON.stringify(searchBody),
				},
				signal,
				timeoutMs,
			);
			let songs = [];
			if (searchRes?.ok) {
				const searchJson = await searchRes.json();
				songs = Array.isArray(searchJson?.req?.data?.body?.song?.list)
					? searchJson.req.data.body.song.list
					: [];
			}
			if (songs.length === 0 && !signal?.aborted) {
				const sosoUrl = `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?w=${encodeURIComponent(query)}&n=5&p=1&format=json`;
				const sosoRes = await fetchWithTimeout(fn, sosoUrl, { method: 'GET' }, signal, timeoutMs);
				if (sosoRes?.ok) {
					const sosoJson = await sosoRes.json();
					const sosoList = Array.isArray(sosoJson?.data?.song?.list) ? sosoJson.data.song.list : [];
					songs = sosoList.map((s) => ({
						id: s?.songid ?? s?.id,
						mid: s?.songmid ?? s?.mid,
						name: s?.songname ?? s?.name ?? s?.title ?? '',
						singer: Array.isArray(s?.singer) ? s.singer : [],
						interval: s?.interval,
					}));
				}
			}
			let best = null;
			let bestScore = 0;
			for (const item of songs) {
				const s = scoreExternalTrackCandidate(meta, {
					title: item?.name || item?.title || '',
					artists: Array.isArray(item?.singer) ? item.singer.map((a) => a?.name || '').filter(Boolean) : [],
					durationMs: (Number(item?.interval) || 0) * 1000,
				});
				if (s > bestScore) {
					bestScore = s;
					best = item;
				}
			}
			const songId = Number(best?.id) || 0;
			const songMid = String(best?.mid || '').trim();
			if (!best || bestScore < 45 || (!songId && !songMid)) {
				setExternalPlatformCache(cacheKey, null);
				return null;
			}
			const lyricBody = {
				comm: { ct: '19', cv: '1859', uin: '0' },
				req: {
					method: 'GetPlayLyricInfo',
					module: 'music.musichallSong.PlayLyricInfo',
					param: {
						songID: songId,
						songMID: songMid,
						qrc: 1,
						trans: 1,
						roma: 1,
						crypt: 1,
					},
				},
			};
			const lrcRes = await fetchWithTimeout(
				fn,
				'https://u.y.qq.com/cgi-bin/musicu.fcg',
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json; charset=utf-8' },
					body: JSON.stringify(lyricBody),
				},
				signal,
				timeoutMs,
			);
			if (!lrcRes?.ok) return null;
			const lrcJson = await lrcRes.json();
			const data = lrcJson?.req?.data || {};
			const rawQrc = String(data.lyric || '').trim();
			if (!rawQrc) {
				setExternalPlatformCache(cacheKey, null);
				return null;
			}
			const qrcText = rawQrc.includes('LyricContent=') || rawQrc.startsWith('[')
				? rawQrc
				: await decryptQrcHex(rawQrc);
			const transText = await decodeOptionalQqExtraText(data.trans);
			const romaText = await decodeOptionalQqExtraText(data.roma);
			const payload = parseQrcToYrcPayload(qrcText, { transText, romaText });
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
	des3QrcTransform,
	decryptQrcHex,
	parseQrcToYrcPayload,
	fetchQqQrcLyrics,
};
