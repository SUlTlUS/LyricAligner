'use strict';

const { amllEnabled } = require('../config');
const { formatWordText } = require('../lyric-utils');

const AMLL_TTML_MIRRORS = [
	'https://amlldb.bikonoo.com/ncm-lyrics/{id}.ttml',
	'https://amll.mirror.dimeta.top/api/db/ncm-lyrics/{id}.ttml',
	'https://raw.githubusercontent.com/amll-dev/amll-ttml-db/main/ncm-lyrics/{id}.ttml',
];
const AMLL_MAX_CACHE = 200;
const AMLL_TIMEOUT_MS = 3500;
const MISS_CACHE_TTL_MS = 5 * 60 * 1000;
const INTERCEPT_BEST_TIMEOUT_MS = 3000;
let preferredAmllMirror = '';
const amllTtmlCache = new Map();
const amllInFlight = new Map();
const XML_ENTITY_MAP = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

const decodeXmlEntities = (input) => String(input ?? '').replace(
	/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g,
	(match, entity) => {
		if (entity[0] === '#') {
			const code = (entity[1] === 'x' || entity[1] === 'X')
				? parseInt(entity.slice(2), 16)
				: parseInt(entity.slice(1), 10);
			return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
				? String.fromCodePoint(code)
				: match;
		}
		return XML_ENTITY_MAP[entity] ?? match;
	}
);

const getXmlAttr = (attrs, name) => {
	const m = String(attrs ?? '').match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*("([^"]*)"|'([^']*)')`));
	return m ? decodeXmlEntities(m[2] ?? m[3] ?? '') : '';
};

const stripXmlTags = (xml) => decodeXmlEntities(String(xml ?? '').replace(/<[^>]+>/g, ''));

const parseTtmlTime = (timeStr) => {
	const raw = String(timeStr ?? '').trim();
	if (!raw) return null;
	const hms = raw.match(/^(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/);
	if (hms) {
		const h = Number(hms[1] || 0);
		const m = Number(hms[2]);
		const s = Number(hms[3]);
		return (Number.isFinite(h) && Number.isFinite(m) && Number.isFinite(s))
			? Math.round((h * 3600 + m * 60 + s) * 1000)
			: null;
	}
	const sec = raw.match(/^(\d+(?:\.\d+)?)s?$/);
	if (sec) {
		const s = Number(sec[1]);
		return Number.isFinite(s) ? Math.round(s * 1000) : null;
	}
	return null;
};

const formatLrcTimestamp = (ms) => {
	const totalMs = Math.max(0, Math.round(ms));
	const min = Math.floor(totalMs / 60000);
	const sec = Math.floor((totalMs % 60000) / 1000);
	const mil = totalMs % 1000;
	return `[${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(mil).padStart(3, '0')}]`;
};

const parseTtmlParagraphSpans = (innerXml) => {
	const words = [];
	const translations = [];
	const romans = [];
	const tagRe = /<\/?span\b([^>]*)>/gi;
	let cursor = 0;
	let pendingSpace = false;
	let m;
	while ((m = tagRe.exec(innerXml)) !== null) {
		if (m[0].startsWith('</')) {
			cursor = tagRe.lastIndex;
			continue;
		}
		if (m.index > cursor && words.length > 0 && /\s/.test(decodeXmlEntities(innerXml.slice(cursor, m.index)))) {
			pendingSpace = true;
		}
		const attrs = m[1] || '';
		if (/\/\s*$/.test(attrs)) {
			cursor = tagRe.lastIndex;
			continue;
		}
		const contentStart = tagRe.lastIndex;
		let depth = 1;
		let contentEnd = innerXml.length;
		let closeEnd = innerXml.length;
		let nested;
		while (depth > 0 && (nested = tagRe.exec(innerXml)) !== null) {
			const isClose = nested[0].startsWith('</');
			const isSelf = !isClose && /\/\s*$/.test(nested[1] || '');
			if (isClose) {
				depth -= 1;
				if (depth === 0) {
					contentEnd = nested.index;
					closeEnd = tagRe.lastIndex;
				}
			} else if (!isSelf) {
				depth += 1;
			}
		}
		const rawContent = innerXml.slice(contentStart, contentEnd);
		const role = getXmlAttr(attrs, 'ttm:role');
		if (role === 'x-bg') {
			cursor = closeEnd;
			continue;
		}
		if (role === 'x-translation') {
			const text = stripXmlTags(rawContent).trim();
			const lang = getXmlAttr(attrs, 'xml:lang').trim();
			if (text) translations.push({ lang, text });
			cursor = closeEnd;
			continue;
		}
		if (role === 'x-roman') {
			const text = stripXmlTags(rawContent).trim();
			if (text) romans.push(text);
			cursor = closeEnd;
			continue;
		}
		const begin = parseTtmlTime(getXmlAttr(attrs, 'begin'));
		const end = parseTtmlTime(getXmlAttr(attrs, 'end'));
		const text = stripXmlTags(rawContent);
		if (begin !== null && end !== null && text.length > 0) {
			if (pendingSpace && words.length > 0 && !/\s$/.test(words[words.length - 1].word)) {
				words[words.length - 1].word += ' ';
			}
			pendingSpace = false;
			words.push({ time: begin, duration: Math.max(0, end - begin), word: text });
		}
		cursor = closeEnd;
	}
	return { words, translations, romans };
};

const doWordIntervalsOverlap = (wordsA, wordsB, toleranceMs = 80) => {
	for (const a of wordsA) {
		const aStart = a.time;
		const aEnd = a.time + a.duration;
		for (const b of wordsB) {
			const bStart = b.time;
			const bEnd = b.time + b.duration;
			const overlap = Math.min(aEnd, bEnd) - Math.max(aStart, bStart);
			if (overlap > toleranceMs) return true;
		}
	}
	return false;
};

const mergeChronologicalWords = (wordsA, wordsB) => {
	const tagged = [
		...wordsA.map((w, idx) => ({ ...w, src: 0, idx })),
		...wordsB.map((w, idx) => ({ ...w, src: 1, idx })),
	];
	tagged.sort((a, b) => (a.time - b.time) || (a.src - b.src) || (a.idx - b.idx));
	const merged = [];
	for (let i = 0; i < tagged.length; i += 1) {
		const cur = { time: tagged[i].time, duration: tagged[i].duration, word: tagged[i].word };
		if (merged.length > 0) {
			const prev = merged[merged.length - 1];
			if (tagged[i].src !== tagged[i - 1].src && !/\s$/.test(prev.word) && !/^\s/.test(cur.word)) {
				prev.word += ' ';
			}
		}
		merged.push(cur);
	}
	if (merged.length > 0) {
		merged[merged.length - 1].word = merged[merged.length - 1].word.replace(/\s+$/, '');
	}
	return merged;
};

const mergeUniqueTranslations = (listA, listB) => {
	const out = [...listA];
	const seen = new Set(listA.map((t) => `${t.lang || ''}\0${t.text}`));
	for (const item of listB) {
		const key = `${item.lang || ''}\0${item.text}`;
		if (!seen.has(key)) {
			seen.add(key);
			out.push(item);
		}
	}
	return out;
};

const mergeUniqueRomans = (listA, listB) => {
	const out = [...listA];
	const seen = new Set(listA);
	for (const r of listB) {
		if (!seen.has(r)) {
			seen.add(r);
			out.push(r);
		}
	}
	return out;
};

const downgradeDuetParagraphs = (entries) => {
	const result = [];
	for (const entry of entries) {
		if (result.length === 0) {
			result.push({
				...entry,
				words: entry.words.map((w) => ({ ...w })),
				translations: [...entry.translations],
				romans: [...entry.romans],
			});
			continue;
		}
		const prev = result[result.length - 1];
		const sameStart = Math.abs(entry.lineBegin - prev.lineBegin) <= 20;
		const contained = entry.lineBegin >= prev.lineBegin && entry.lineEnd <= prev.lineEnd + 20;
		if ((sameStart || contained) && !doWordIntervalsOverlap(prev.words, entry.words)) {
			prev.words = mergeChronologicalWords(prev.words, entry.words);
			prev.lineBegin = Math.min(prev.lineBegin, entry.lineBegin);
			prev.lineEnd = Math.max(prev.lineEnd, entry.lineEnd);
			prev.translations = mergeUniqueTranslations(prev.translations, entry.translations);
			prev.romans = mergeUniqueRomans(prev.romans, entry.romans);
			continue;
		}
		const cloned = {
			...entry,
			words: entry.words.map((w) => ({ ...w })),
			translations: [...entry.translations],
			romans: [...entry.romans],
		};
		if (sameStart) {
			const prevFirst = prev.words[0]?.time ?? prev.lineBegin;
			const curFirst = cloned.words[0]?.time ?? cloned.lineBegin;
			if (curFirst < prevFirst) {
				result[result.length - 1] = cloned;
				prev.lineBegin = Math.max(prevFirst, cloned.lineBegin + 1);
				prev.lineEnd = Math.max(prev.lineEnd, prev.lineBegin);
				result.push(prev);
			} else {
				cloned.lineBegin = Math.max(curFirst, prev.lineBegin + 1);
				cloned.lineEnd = Math.max(cloned.lineEnd, cloned.lineBegin);
				result.push(cloned);
			}
			continue;
		}
		result.push(cloned);
	}
	return result;
};

const normalizeDuetText = (text) => String(text ?? '').replace(/\s+/g, '').replace(/\(/g, '（');

const parseTtmlHeadAgents = (xml) => {
	const groupAgents = new Set(['v1000']);
	const headMatch = String(xml ?? '').match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
	if (!headMatch) return groupAgents;
	const agentRe = /<ttm:agent\b([^>]*)\/?\s*>/gi;
	let m;
	while ((m = agentRe.exec(headMatch[1])) !== null) {
		const attrs = m[1] || '';
		const id = getXmlAttr(attrs, 'xml:id') || getXmlAttr(attrs, 'id');
		const type = getXmlAttr(attrs, 'type').toLowerCase();
		if (id && (type === 'group' || type === 'other')) {
			groupAgents.add(id);
		}
	}
	return groupAgents;
};

const parseTtmlToYrcPayload = (ttmlXml, { rawOutput = false, includeRaw = true } = {}) => {
	const xml = String(ttmlXml ?? '');
	if (!xml) return null;
	const bodyMatch = xml.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
	const bodyContent = bodyMatch ? bodyMatch[1] : xml;
	const rawEntries = [];
	const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/gi;
	let pMatch;
	while ((pMatch = pRe.exec(bodyContent)) !== null) {
		const attrs = pMatch[1] || '';
		const { words, translations, romans } = parseTtmlParagraphSpans(pMatch[2] || '');
		if (!words.length) continue;
		const pBegin = parseTtmlTime(getXmlAttr(attrs, 'begin'));
		const pEnd = parseTtmlTime(getXmlAttr(attrs, 'end'));
		const lineBegin = pBegin ?? words[0].time;
		const last = words[words.length - 1];
		const lineEnd = pEnd ?? (last.time + last.duration);
		rawEntries.push({
			lineBegin,
			lineEnd,
			words,
			translations,
			romans,
			agent: getXmlAttr(attrs, 'ttm:agent'),
		});
	}
	if (!rawEntries.length) return null;

	const buildPayloadFromEntries = (entries, isRaw) => {
		const groupAgents = isRaw ? parseTtmlHeadAgents(xml) : null;
		const yrcLines = [];
		const lrcLines = [];
		const tlyricByLang = new Map();
		const romalrcLines = [];
		const duetTimes = [];
		const duetEntries = [];
		let primaryAgent = '';
		for (const entry of entries) {
			const { lineBegin, lineEnd, words, translations, romans, agent } = entry;
			const lineDuration = Math.max(0, lineEnd - lineBegin);
			const plain = words.map((w) => w.word).join('').trim();
			if (isRaw && agent && !groupAgents.has(agent)) {
				if (!primaryAgent) {
					primaryAgent = agent;
				} else if (agent !== primaryAgent) {
					duetTimes.push(lineBegin);
					duetEntries.push({
						time: lineBegin,
						text: normalizeDuetText(plain),
					});
				}
			}
			yrcLines.push(`[${lineBegin},${lineDuration}]${words.map((w) => `(${w.time},${w.duration},0)${formatWordText(w.word)}`).join('')}`);
			const ts = formatLrcTimestamp(lineBegin);
			lrcLines.push(`${ts}${plain}`);
			if (translations.length) {
				const buckets = new Map();
				for (const item of translations) {
					const k = item.lang || '';
					if (!buckets.has(k)) buckets.set(k, []);
					buckets.get(k).push(item.text);
				}
				for (const [k, list] of buckets.entries()) {
					if (!tlyricByLang.has(k)) tlyricByLang.set(k, []);
					tlyricByLang.get(k).push(`${ts}${list.join(' / ')}`);
				}
			}
			if (romans.length) {
				romalrcLines.push(`${ts}${romans.join(' ')}`);
			}
		}
		if (!yrcLines.length) return null;
		let tlyricByLangObj = null;
		if (isRaw && tlyricByLang.size > 0) {
			tlyricByLangObj = {};
			for (const [k, lines] of tlyricByLang.entries()) {
				tlyricByLangObj[k] = lines.join('\n');
			}
		}
		const pickTlyric = () => {
			for (const pref of ['zh-Hans', 'zh-CN', 'zh', 'zh-Hant', 'zh-TW', '']) {
				if (tlyricByLang.has(pref)) return tlyricByLang.get(pref).join('\n');
			}
			const first = tlyricByLang.values().next().value;
			return first ? first.join('\n') : '';
		};
		const tlyric = tlyricByLang.size ? pickTlyric() : '';
		return {
			yrc: { lyric: yrcLines.join('\n') },
			lrc: { lyric: lrcLines.join('\n') },
			...(tlyric ? { tlyric: { lyric: tlyric } } : {}),
			...(tlyricByLangObj ? { tlyricByLang: tlyricByLangObj } : {}),
			...(romalrcLines.length ? { romalrc: { lyric: romalrcLines.join('\n') } } : {}),
			...(isRaw && duetTimes.length ? { duetTimes } : {}),
			...(isRaw && duetEntries.length ? { duetEntries } : {}),
			...(isRaw ? { amllMetaComplete: true } : {}),
			source: { name: 'AMLL TTML DB' },
		};
	};

	if (rawOutput) {
		return buildPayloadFromEntries(rawEntries, true);
	}
	const stdPayload = buildPayloadFromEntries(downgradeDuetParagraphs(rawEntries), false);
	if (!stdPayload) return null;
	if (includeRaw) {
		const rawPayload = buildPayloadFromEntries(rawEntries, true);
		if (rawPayload) {
			stdPayload.amllRaw = rawPayload;
		}
	}
	return stdPayload;
};

const getAmllCacheEntry = (songId) => {
	if (!amllTtmlCache.has(songId)) return { hit: false, value: null };
	const entry = amllTtmlCache.get(songId);
	if (entry && entry.expiresAt > 0 && Date.now() >= entry.expiresAt) {
		amllTtmlCache.delete(songId);
		return { hit: false, value: null };
	}
	return { hit: true, value: entry ? entry.value : null };
};

const setAmllCache = (songId, value) => {
	if (amllTtmlCache.size >= AMLL_MAX_CACHE && !amllTtmlCache.has(songId)) {
		const oldest = amllTtmlCache.keys().next().value;
		if (oldest !== undefined) amllTtmlCache.delete(oldest);
	}
	amllTtmlCache.set(songId, {
		value,
		expiresAt: value ? 0 : Date.now() + MISS_CACHE_TTL_MS,
	});
};

const fetchAmllTtmlLyrics = async (songId, { signal, fetchImpl, mirrors = AMLL_TTML_MIRRORS, timeoutMs = AMLL_TIMEOUT_MS } = {}) => {
	const id = String(songId ?? '').trim();
	const fn = fetchImpl || (typeof fetch === 'function' ? fetch : null);
	if (!/^[1-9]\d*$/.test(id) || !fn) return null;
	const cacheKey = id;
	const cached = getAmllCacheEntry(cacheKey);
	if (cached.hit) return cached.value;
	if (amllInFlight.has(cacheKey)) return amllInFlight.get(cacheKey);
	const orderedMirrors = (preferredAmllMirror && mirrors.includes(preferredAmllMirror))
		? [preferredAmllMirror, ...mirrors.filter((m) => m !== preferredAmllMirror)]
		: mirrors;
	const job = (async () => {
		for (const tpl of orderedMirrors) {
			if (signal?.aborted) return null;
			const url = tpl.replace('{id}', encodeURIComponent(id));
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
				const res = await fn(url, controller ? { signal: controller.signal } : undefined);
				if (res?.status === 404) {
					preferredAmllMirror = tpl;
					setAmllCache(cacheKey, null);
					return null;
				}
				if (!res?.ok) continue;
				preferredAmllMirror = tpl;
				const xml = await res.text();
				const payload = parseTtmlToYrcPayload(xml);
				setAmllCache(cacheKey, payload);
				return payload;
			} catch (_) {
				if (signal?.aborted) return null;
			} finally {
				if (timer !== null && typeof clearTimeout === 'function') clearTimeout(timer);
				signal?.removeEventListener?.('abort', onAbort);
			}
		}
		return null;
	})();
	amllInFlight.set(cacheKey, job);
	try {
		return await job;
	} finally {
		amllInFlight.delete(cacheKey);
	}
};

module.exports = {
	AMLL_TTML_MIRRORS,
	AMLL_MAX_CACHE,
	AMLL_TIMEOUT_MS,
	MISS_CACHE_TTL_MS,
	INTERCEPT_BEST_TIMEOUT_MS,
	XML_ENTITY_MAP,
	formatLrcTimestamp,
	amllTtmlCache,
	getAmllCacheEntry,
	parseTtmlToYrcPayload,
	fetchAmllTtmlLyrics,
};
