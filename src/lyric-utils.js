'use strict';

const {
	CJK_CHAR_PATTERN,
	enSyllablesEnabled,
} = require('./config');
const {
	splitEnglishWordToSyllables,
	getEnSyllableWeight,
} = require('./phoneme-tables');

const extractAlignableText = (rawText) => {
	const text = String(rawText ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim();
	if (!text || text.length > 300) {
		return '';
	}
	if (!/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u1100-\u11ff\u3130-\u318fA-Za-z\u00C0-\u024F]/.test(text)) {
		return '';
	}
	return text;
};

const METADATA_ROLE_PART = '(?:作词|作詞|填词|词|作曲|曲|词曲|编曲|編曲|制作人|制作|监制|策划|企划|统筹|出品|发行|推广|宣传|文案|视觉|封面|演唱|原唱|翻唱|主唱|歌|唄|歌唱|和声|和声编写|伴唱|配唱|人声|录音|录音师|录音室|混音|混音师|混音室|母带|后期|吉他|电吉他|木吉他|贝斯|鼓|打击乐|键盘|钢琴|弦乐|小提琴|大提琴|古筝|二胡|笛子|琵琶|萨克斯|音乐总监|音乐制作|版权|翻译|校对|时间轴|歌词制作|LRC制作|字幕|鸣谢|专辑|歌名|曲名|OP|SP|ISRC|BPM|コーラス|ギター|ベース|ドラム|キーボード|ピアノ|ミックス|マスタリング|Lyrics?|Lyricist|Music|Composer|Composed|Arranger|Arranged|Producer|Produced|Written|Vocals?|Singer|Artist|Mix(?:ed|ing)?|Master(?:ed|ing)?|Record(?:ed|ing)?|Guitar|Bass|Drums?|Piano|Keyboard|Strings?|Chorus|Backing|Director|Label|Publisher|Album|Title|Song|Track)';
const METADATA_COLON_RE = new RegExp(`^${METADATA_ROLE_PART}(?:\\s*[\\/／、・,&＆+]\\s*${METADATA_ROLE_PART})*\\s*[:：]`, 'i');
const METADATA_BY_RE = /^(?:lyrics|music|composed|arranged|produced|written|mixed|mastered|performed|sung|vocals?)\s+by\b/i;
const METADATA_NOTICE_RE = /(?:纯音乐.*请欣赏|没有填词的纯音乐|未经著作权人许可|不得翻唱.*翻录|版权所有|all\s+rights\s+reserved|copyright\s*[©(])/i;
const METADATA_INSTRUMENTAL_RE = /^(?:pure\s*music|instrumental|inst\.?)$/i;
const METADATA_END_RE = /^[-—–=~～·•*\s]*(?:end|fin|完|终|終)[-—–=~～·•*\s]*$/i;
const METADATA_PLATFORM_RE = /^(?:网易云音乐|QQ音乐|酷狗音乐|酷我音乐|虾米音乐|咪咕音乐)(?:\s*[:：\-—–·|]|$)/i;
const METADATA_SECTION_RE = /^(?:\[[^\]]{1,24}\]|【[^】]{1,24}】|\([^)]{1,24}\)|（[^）]{1,24}）)$/;
const METADATA_SECTION_WORD_RE = /(?:intro|verse|chorus|pre-?chorus|bridge|outro|interlude|hook|solo|rap|instrumental|music|break|refrain|coda|前奏|间奏|尾奏|主歌|副歌|桥段|过门|独奏|吉他|钢琴|萨克斯|念白|旁白|合声|合唱|伴奏)/i;

const normalizeMetaMatch = (val) => String(val ?? '').toLowerCase().replace(/\s+/g, '');

const isMetadataLyricLine = (rawText, opts = {}) => {
	const text = String(rawText ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
	if (!text) return true;
	if (METADATA_COLON_RE.test(text)) return true;
	if (METADATA_BY_RE.test(text)) return true;
	if (METADATA_NOTICE_RE.test(text)) return true;
	if (METADATA_INSTRUMENTAL_RE.test(text)) return true;
	if (METADATA_END_RE.test(text)) return true;
	if (METADATA_PLATFORM_RE.test(text)) return true;
	if (METADATA_SECTION_RE.test(text) && METADATA_SECTION_WORD_RE.test(text)) return true;

	const idx = Number.isInteger(opts?.idx) ? opts.idx : -1;
	const timeMs = Number(opts?.timeMs ?? 0);
	const songName = String(opts?.songName ?? '').trim();
	const artist = String(opts?.artist ?? '').trim();
	if (songName && ((idx >= 0 && idx <= 2) || timeMs <= 5000)) {
		const normLine = normalizeMetaMatch(text);
		const normSong = normalizeMetaMatch(songName);
		if (normSong && normLine === normSong) return true;
		const parts = text.split(/\s*[-—–/|]\s*/).map(normalizeMetaMatch).filter(Boolean);
		if (normSong && parts.length === 2 && artist) {
			const artistVariants = [normalizeMetaMatch(artist)];
			for (const seg of artist.split(/\s*[\/／、,&＆]\s*/)) {
				const n = normalizeMetaMatch(seg);
				if (n && !artistVariants.includes(n)) artistVariants.push(n);
			}
			const [a, b] = parts;
			if ((a === normSong && artistVariants.includes(b)) || (b === normSong && artistVariants.includes(a))) {
				return true;
			}
		}
	}
	return false;
};

const FR_COMMON_WORD_RE = /\b(?:je|tu|il|elle|nous|vous|ils|elles|le|la|les|un|une|des|du|de|et|ou|mais|pour|dans|sur|avec|sans|pas|plus|qui|que|mon|ton|son|ma|ta|sa|mes|tes|ses|c'est|j'ai|n'est|est|suis|être|avoir|amour|cœur|nuit|jour|toujours|jamais|merci)\b/gi;
const FR_DIACRITIC_RE = /[àâäæçéèêëîïôœùûüÿ]/i;
const isRapLine = (text, lengthMs) => {
	const raw = String(text ?? '');
	const len = Number(lengthMs) || 0;
	if (!raw || len < 800) return false;
	const durSec = Math.max(0.8, len / 1000);
	const words = raw.match(/[A-Za-z\u00C0-\u024F]+(?:'[A-Za-z\u00C0-\u024F]+)*/g) || [];
	const cjk = raw.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g) || [];
	return (words.length / durSec) >= 4.2 || (cjk.length / durSec) >= 6.8;
};

const detectSongLanguage = (lines) => {
	let kanaCount = 0;
	let hangulCount = 0;
	let frScore = 0;
	let hasCjk = false;
	let hasLatin = false;
	if (Array.isArray(lines)) {
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			const t = String(line?.originalLyric ?? '');
			if (isMetadataLyricLine(t, { idx: i, timeMs: Number(line?.time ?? 0) })) continue;
			const kana = t.match(/[\u3040-\u30ff]/g);
			if (kana) kanaCount += kana.length;
			const hangul = t.match(/[\uac00-\ud7af]/g);
			if (hangul) hangulCount += hangul.length;
			if (!hasCjk && /[\u3400-\u9fff]/.test(t)) hasCjk = true;
			if (/[A-Za-z\u00C0-\u024F]/.test(t)) {
				hasLatin = true;
				if (FR_DIACRITIC_RE.test(t)) frScore += 2;
				const frWords = t.match(FR_COMMON_WORD_RE);
				if (frWords) frScore += frWords.length;
			}
		}
	}
	if (hangulCount >= 2 && hangulCount >= kanaCount) return 'ko';
	if (kanaCount >= 2) return 'ja';
	if (hasCjk) return 'zh';
	if (hasLatin && frScore >= 2) return 'fr';
	if (hasLatin) return 'en';
	return 'auto';
};

const orderLineIndicesForAlignment = (total, startIndex = 0) => {
	const count = Math.max(0, Math.floor(Number(total) || 0));
	if (count === 0) return [];
	const start = ((Math.floor(Number(startIndex) || 0) % count) + count) % count;
	const order = [];
	for (let i = 0; i < count; i += 1) {
		order.push((start + i) % count);
	}
	return order;
};

const formatWordText = (word) => String(word ?? '').replace(/\(/g, '（');

const buildAlignedLineSpans = (originalText, alignedChars, { expandEnSyllables } = {}) => {
	const raw = String(originalText ?? '');
	if (!Array.isArray(alignedChars) || alignedChars.length === 0) return null;
	const shouldExpandEn = expandEnSyllables !== undefined ? Boolean(expandEnSyllables) : enSyllablesEnabled();

	const hasCharOffsets = alignedChars.every(
		(item) => Number.isFinite(Number(item?.start_char)) && Number.isFinite(Number(item?.end_char))
	);
	if (hasCharOffsets) {
		const spans = [];
		let cursor = 0;
		let leadingPrefix = '';
		for (let i = 0; i < alignedChars.length; i += 1) {
			const item = alignedChars[i];
			const sc = Math.max(cursor, Math.min(raw.length, Math.floor(Number(item.start_char))));
			const ec = Math.max(sc, Math.min(raw.length, Math.floor(Number(item.end_char))));
			if (ec <= sc) continue;
			const gap = raw.slice(cursor, sc);
			const piece = raw.slice(sc, ec);
			const startMs = Math.max(0, Math.round(Number(item.start_ms) || 0));
			const endMs = Math.max(startMs + 1, Math.round(Number(item.end_ms) || startMs + 1));
			const isStandaloneEnWord = shouldExpandEn
				&& (sc === 0 || !/[A-Za-z]/.test(raw[sc - 1]))
				&& (ec === raw.length || !/[A-Za-z]/.test(raw[ec]))
				&& /^[A-Za-z]+(?:'[A-Za-z]+)*$/.test(piece);
			const sylParts = isStandaloneEnWord ? splitEnglishWordToSyllables(piece) : null;
			if (sylParts && sylParts.length > 1 && (endMs - startMs) >= sylParts.length) {
				const weights = sylParts.map((p) => getEnSyllableWeight(p));
				const totalW = weights.reduce((acc, v) => acc + v, 0) || 1;
				const totalDur = endMs - startMs;
				let accW = 0;
				let prevEnd = startMs;
				for (let pIdx = 0; pIdx < sylParts.length; pIdx += 1) {
					const part = sylParts[pIdx];
					const pStart = pIdx === 0
						? startMs
						: Math.min(endMs - (sylParts.length - pIdx), prevEnd);
					accW += weights[pIdx];
					const rawEnd = pIdx === sylParts.length - 1
						? endMs
						: Math.round(startMs + totalDur * (accW / totalW));
					const pEnd = Math.max(pStart + 1, Math.min(endMs - (sylParts.length - 1 - pIdx), rawEnd));
					prevEnd = pEnd;
					if (pIdx === 0) {
						if (spans.length === 0) {
							leadingPrefix += gap;
							spans.push({ time: pStart, duration: pEnd - pStart, word: leadingPrefix + part });
							leadingPrefix = '';
						} else {
							spans[spans.length - 1].word += gap;
							spans.push({ time: pStart, duration: pEnd - pStart, word: part });
						}
					} else {
						spans.push({ time: pStart, duration: pEnd - pStart, word: part });
					}
				}
			} else if (spans.length === 0) {
				leadingPrefix += gap;
				spans.push({
					time: startMs,
					duration: endMs - startMs,
					word: leadingPrefix + piece,
				});
				leadingPrefix = '';
			} else {
				spans[spans.length - 1].word += gap;
				spans.push({
					time: startMs,
					duration: endMs - startMs,
					word: piece,
				});
			}
			cursor = ec;
		}
		if (spans.length > 0 && cursor < raw.length) {
			spans[spans.length - 1].word += raw.slice(cursor);
		}
		return spans.length ? spans : null;
	}

	const chars = Array.from(raw);
	const spans = [];
	let alignedIdx = 0;
	let leadingPrefix = '';

	for (let i = 0; i < chars.length; i += 1) {
		const ch = chars[i];
		const isCjk = /[\u3400-\u9fff]/.test(ch);
		if (isCjk && alignedIdx < alignedChars.length) {
			const item = alignedChars[alignedIdx];
			const startMs = Math.max(0, Math.round(Number(item.start_ms) || 0));
			const endMs = Math.max(startMs + 1, Math.round(Number(item.end_ms) || startMs + 1));
			spans.push({
				time: startMs,
				duration: endMs - startMs,
				word: leadingPrefix + ch,
			});
			leadingPrefix = '';
			alignedIdx += 1;
		} else if (spans.length > 0) {
			spans[spans.length - 1].word += ch;
		} else {
			leadingPrefix += ch;
		}
	}

	return spans.length ? spans : null;
};

const buildHubertFaYrc = (lines, alignedByIndex) => {
	if (!Array.isArray(lines) || lines.length === 0) return '';
	const rows = [];
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];
		if (!line || line.isInterlude || !line.originalLyric) continue;
		const lineTime = Math.max(0, Math.round(Number(line.time) || 0));
		const nextLine = lines[i + 1];
		const fallbackDuration = Math.max(
			1,
			Math.round(
				Number(line.duration) > 0
					? Number(line.duration)
					: (nextLine ? Number(nextLine.time) - lineTime : 4000)
			)
		);

		const aligned = alignedByIndex.get(i);
		if (Array.isArray(aligned) && aligned.length > 0) {
			const spans = buildAlignedLineSpans(line.originalLyric, aligned);
			if (spans && spans.length > 0) {
				const firstStart = spans[0].time;
				const lineStart = (firstStart >= lineTime && firstStart - lineTime <= 250) ? lineTime : firstStart;
				const lastSpan = spans[spans.length - 1];
				const lineDuration = Math.max(1, (lastSpan.time + lastSpan.duration) - lineStart);
				const encoded = spans
					.map((s) => `(${s.time},${s.duration},0)${formatWordText(s.word)}`)
					.join('');
				rows.push(`[${lineStart},${lineDuration}]${encoded}`);
				continue;
			}
		}

		const safeText = formatWordText(line.originalLyric);
		rows.push(`[${lineTime},${fallbackDuration}](${lineTime},${fallbackDuration},0)${safeText}`);
	}
	return rows.join('\n');
};

const parseSimpleLrc = (rawLrc) => {
	const raw = String(rawLrc ?? '').trim();
	if (!raw) return [];
	const offsetMatch = raw.match(/\[offset\s*:\s*(-?\d+)\s*\]/i);
	const offsetMs = offsetMatch ? Number(offsetMatch[1]) || 0 : 0;
	const tagRe = /\[(\d+):(\d+)(?:[.:](\d+))?\]/g;
	const rows = new Map();
	for (const line of raw.split(/\r?\n/)) {
		const matches = [...line.matchAll(tagRe)];
		if (!matches.length) continue;
		const text = line.replace(tagRe, '').trim();
		for (const m of matches) {
			const fracMs = m[3] ? Math.round(Number('0.' + m[3]) * 1000) : 0;
			const rawT = Number(m[1]) * 60000 + Number(m[2]) * 1000 + fracMs;
			const t = Math.max(0, Math.round(rawT - offsetMs));
			if (Number.isFinite(t) && t >= 0) {
				if (text || !rows.has(t)) rows.set(t, text);
			}
		}
	}
	const times = [...rows.keys()].sort((a, b) => a - b);
	const kept = [];
	for (let i = 0; i < times.length; i++) {
		const t = times[i];
		const text = rows.get(t);
		const nextT = times[i + 1];
		if (text) {
			kept.push({ time: t, text });
		} else if (nextT !== undefined && (nextT - t) > 5000 && kept.length > 0 && kept[kept.length - 1].text) {
			kept.push({ time: t, text: '' });
		}
	}
	const lines = [];
	for (let i = 0; i < kept.length; i++) {
		const cur = kept[i];
		if (!cur.text) continue;
		const next = kept[i + 1];
		lines.push({
			time: cur.time,
			duration: next !== undefined ? Math.max(1, next.time - cur.time) : 4000,
			originalLyric: cur.text,
		});
	}
	return lines;
};

module.exports = {
	FR_DIACRITIC_RE,
	extractAlignableText,
	isMetadataLyricLine,
	isRapLine,
	detectSongLanguage,
	orderLineIndicesForAlignment,
	formatWordText,
	buildAlignedLineSpans,
	buildHubertFaYrc,
	parseSimpleLrc,
};
