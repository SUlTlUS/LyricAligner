'use strict';

const {
	CJK_CHAR_PATTERN,
	enSyllablesEnabled,
} = require('./config');
const {
	getZhCharWeight,
	splitEnglishWordToSyllables,
	getEnSyllableWeight,
	ZH_LIGHT_PARTICLES,
	EN_FUNCTION_WORDS,
	EN_WORD_WEIGHTS,
	KANA_DIGRAPHS,
	KANA_SINGLES,
	KO_COMPOUND_VOWELS,
} = require('./phoneme-tables');
const {
	FR_DIACRITIC_RE,
	isMetadataLyricLine,
	isRapLine,
	formatWordText,
} = require('./lyric-utils');

const getEnWordWeight = (text) => {
	const fullLower = text.toLowerCase();
	if (Object.prototype.hasOwnProperty.call(EN_WORD_WEIGHTS, fullLower)) {
		return EN_WORD_WEIGHTS[fullLower];
	}
	const lower = fullLower.replace(/'[a-z]*$/, '');
	if (Object.prototype.hasOwnProperty.call(EN_WORD_WEIGHTS, lower)) {
		return EN_WORD_WEIGHTS[lower];
	}
	if (!lower) return 1.0;
	const diphthongMatches = lower.match(/ai|ay|oi|oy|ou|ow|au|aw|ei|ey|ie/g);
	let normalized = lower.replace(/(?:tion|sion|cial|tial|ious|eous)$/g, 'shun');
	const groups = normalized.match(/[aeiouy]+/g) || [];
	let syllables = groups.length || 1;
	if (normalized.length > 3 && /e$/.test(normalized) && !/(?:le|ee|oe|ye)$/.test(normalized) && syllables > 1) {
		syllables -= 1;
	} else if (normalized.length > 4 && /[^td]ed$/.test(normalized) && syllables > 1) {
		syllables -= 1;
	} else if (normalized.length > 4 && /[^sxzch]es$/.test(normalized) && syllables > 1) {
		syllables -= 1;
	}
	syllables = Math.max(1, syllables);
	const diphCount = Math.min(syllables, diphthongMatches ? diphthongMatches.length : 0);
	const consonants = (normalized.match(/[bcdfghjklmnpqrstvwxz]/g) || []).length;
	return Math.max(0.4, diphCount * 1.25 + (syllables - diphCount) * 1.0 + consonants * 0.28);
};

const toKatakana = (str) => {
	let out = '';
	for (let i = 0; i < str.length; i++) {
		const c = str.charCodeAt(i);
		out += c >= 0x3041 && c <= 0x3096 ? String.fromCharCode(c + 0x60) : str[i];
	}
	return out;
};
const kanaTokenRomajiCandidates = (text) => {
	const kata = toKatakana(text).replace(/[ッー]+/g, '');
	if (kata.length >= 2 && Object.prototype.hasOwnProperty.call(KANA_DIGRAPHS, kata.slice(0, 2))) {
		return KANA_DIGRAPHS[kata.slice(0, 2)];
	}
	if (kata.length >= 1 && Object.prototype.hasOwnProperty.call(KANA_SINGLES, kata[0])) {
		return KANA_SINGLES[kata[0]];
	}
	return [];
};
const tokenizeRomaji = (romanLyric, enSet) => {
	const raw = String(romanLyric ?? '')
		.replace(/ā/gi, 'aa').replace(/ī/gi, 'ii').replace(/ū/gi, 'uu').replace(/ē/gi, 'ee').replace(/ō/gi, 'ou')
		.trim();
	if (!raw) return [];
	const out = [];
	const parts = raw.split(/\s+/);
	const moraRe = /([bcdfghjklmpqrstvwz])(?=\1)|(?:sh|ch|ts|ky|gy|sy|zy|ty|dy|ny|hy|by|py|my|ry|dj|dz|kw|gw|[bcdfghjklmnpqrstvwz])?[aeiou]|n(?![aeiouy])/gi;
	for (const part of parts) {
		const cleaned = part.replace(/^[^A-Za-z0-9']+|[^A-Za-z0-9']+$/g, '');
		if (!cleaned) continue;
		const lower = cleaned.toLowerCase();
		if (enSet.has(lower)) {
			out.push({ type: 'en', value: lower, units: 1 });
			continue;
		}
		const seg = lower.replace(/'/g, '');
		moraRe.lastIndex = 0;
		let mm;
		while ((mm = moraRe.exec(seg)) !== null) {
			if (mm[1]) {
				out.push({ type: 'cl', value: 'cl', units: 0.45 });
			} else {
				out.push({ type: 'mora', value: mm[0], units: 1.0 });
			}
		}
	}
	return out;
};
const estimateJapaneseMoraWeights = (tokens, romanLyric) => {
	const enSet = new Set();
	for (const t of tokens) {
		if (t.kind === 'en') enSet.add(t.text.toLowerCase());
	}
	const morae = tokenizeRomaji(romanLyric, enSet);
	const unitBase = 1.15;
	if (!morae.length) {
		for (const t of tokens) {
			if (t.kind === 'kanji') t.weight = 2.0 * unitBase;
			else if (t.kind === 'kana') t.weight = (1.0 + t.longCount * 0.55 + t.sokuonCount * 0.45) * unitBase;
		}
		return;
	}
	const anchors = [];
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		if (t.kind === 'en') {
			anchors.push({ ti: i, type: 'en', cands: [t.text.toLowerCase()] });
		} else if (t.kind === 'kana' && t.cands.length) {
			anchors.push({ ti: i, type: 'mora', cands: t.cands });
		}
	}
	const A = anchors.length;
	const M = morae.length;
	const T = tokens.length;
	const NEG = -1e9;
	const dp = Array.from({ length: A + 1 }, () => new Float64Array(M + 1));
	const pick = Array.from({ length: A + 1 }, () => new Uint8Array(M + 1));
	for (let i = 1; i <= A; i++) {
		const anc = anchors[i - 1];
		const relT = anc.ti / Math.max(1, T);
		for (let j = 1; j <= M; j++) {
			let best = dp[i - 1][j];
			let dir = 1; // skip anchor
			if (dp[i][j - 1] > best) {
				best = dp[i][j - 1];
				dir = 2; // skip mora
			}
			const mItem = morae[j - 1];
			if (mItem.type === anc.type && anc.cands.includes(mItem.value)) {
				const relM = (j - 1) / Math.max(1, M);
				const score = dp[i - 1][j - 1] + 10.0 - Math.abs(relT - relM) * 0.5;
				if (score > best && score > NEG) {
					best = score;
					dir = 3; // match
				}
			}
			dp[i][j] = best;
			pick[i][j] = dir;
		}
	}
	const matched = [];
	let ai = A, mj = M;
	while (ai > 0 && mj > 0) {
		const d = pick[ai][mj];
		if (d === 3) {
			matched.push([anchors[ai - 1].ti, mj - 1]);
			ai--; mj--;
		} else if (d === 1) {
			ai--;
		} else {
			mj--;
		}
	}
	matched.reverse();
	const bounds = [[-1, -1], ...matched, [T, M]];
	for (let b = 0; b < bounds.length - 1; b++) {
		const [ti0, mj0] = bounds[b];
		const [ti1, mj1] = bounds[b + 1];
		const kanjiIndices = [];
		for (let k = ti0 + 1; k < ti1; k++) {
			if (tokens[k].kind === 'kanji') kanjiIndices.push(k);
		}
		if (!kanjiIndices.length) continue;
		let spanUnits = 0;
		for (let mIdx = mj0 + 1; mIdx < mj1; mIdx++) {
			spanUnits += morae[mIdx].units;
		}
		const perKanji = spanUnits > 0 ? Math.max(0.8, spanUnits / kanjiIndices.length) : 2.0;
		for (const k of kanjiIndices) {
			tokens[k].weight = perKanji * unitBase;
		}
	}
	for (const t of tokens) {
		if (t.kind === 'kana') {
			t.weight = (1.0 + t.longCount * 0.55 + t.sokuonCount * 0.45) * unitBase;
		} else if (t.kind === 'kanji' && !(t.weight > 0)) {
			t.weight = 2.0 * unitBase;
		}
	}
};

const getKoCharWeight = (ch) => {
	const code = ch.charCodeAt(0) - 0xAC00;
	if (code < 0 || code > 11171) return 1.0;
	const batchim = (code % 28) !== 0;
	const vowel = Math.floor(code / 28) % 21;
	return 1.0 + (batchim ? 0.18 : 0) + (KO_COMPOUND_VOWELS.has(vowel) ? 0.15 : 0);
};
const getFrWordWeight = (text) => {
	const lower = String(text || '').toLowerCase().replace(/^[a-z]'/, '');
	if (!lower) return 1.0;
	const groups = lower.match(/[aeiouyàâäæéèêëîïôœùûüÿ]+/g) || [];
	let syllables = groups.length || 1;
	if (lower.length > 2 && /(?:e|es|ent)$/.test(lower) && !/(?:é|ée|ées|és)$/.test(lower) && syllables > 1) {
		syllables -= 1;
	}
	syllables = Math.max(1, syllables);
	const consonants = (lower.match(/[bcdfghjklmnpqrstvwxzç]/g) || []).length;
	return Math.max(0.45, syllables * 1.08 + consonants * 0.26);
};
const tokenizeLineForPrediction = (originalText, opts = {}) => {
	const raw = String(originalText ?? '');
	if (!raw) return { tokens: [], totalWeight: 0 };
	const lang = opts?.lang || '';
	const romanLyric = opts?.romanLyric || '';
	const isJaLine = lang === 'ja' || /[\u3040-\u30ff]/.test(raw);
	const isFrLine = lang === 'fr' || FR_DIACRITIC_RE.test(raw);
	const tokenRe = /[A-Za-z\u00C0-\u024F]+(?:'[A-Za-z\u00C0-\u024F]+)*|[\u3040-\u30ff][ゃゅょぁぃぅぇぉゎャュョァィゥェォヮっッー]*|[\uac00-\ud7af]|[\u3400-\u9fff]/g;
	const tokens = [];
	let m;
	while ((m = tokenRe.exec(raw)) !== null) {
		const text = m[0];
		const start_char = m.index;
		const end_char = start_char + text.length;
		if (/^[A-Za-z\u00C0-\u024F]/.test(text)) {
			const isFrWord = lang === 'fr' || FR_DIACRITIC_RE.test(text);
			if (!isFrWord) {
				const useEnSyllables = opts?.enSyllables !== undefined ? Boolean(opts.enSyllables) : enSyllablesEnabled();
				if (useEnSyllables) {
					const parts = splitEnglishWordToSyllables(text);
					if (parts.length > 1) {
						const wordWeight = getEnWordWeight(text);
						const rawWeights = parts.map((p, pIdx) => getEnSyllableWeight(p, pIdx, parts.length));
						const rawSum = rawWeights.reduce((acc, v) => acc + v, 0) || 1;
						let pos = start_char;
						for (let pIdx = 0; pIdx < parts.length; pIdx += 1) {
							const part = parts[pIdx];
							tokens.push({
								kind: 'en',
								text: part,
								start_char: pos,
								end_char: pos + part.length,
								weight: wordWeight * (rawWeights[pIdx] / rawSum),
								pause: 0,
							});
							pos += part.length;
						}
						continue;
					}
				}
			}
			const w = isFrWord ? getFrWordWeight(text) : getEnWordWeight(text);
			tokens.push({ kind: isFrWord ? 'fr' : 'en', text, start_char, end_char, weight: w, pause: 0 });
		} else if (/^[\uac00-\ud7af]/.test(text)) {
			tokens.push({ kind: 'ko', text, start_char, end_char, weight: getKoCharWeight(text), pause: 0 });
		} else if (/^[\u3040-\u30ff]/.test(text)) {
			const longCount = (text.match(/ー/g) || []).length;
			const sokuonCount = (text.match(/[っッ]/g) || []).length;
			const cands = kanaTokenRomajiCandidates(text);
			tokens.push({
				kind: 'kana', text, start_char, end_char, longCount, sokuonCount, cands,
				weight: (1.0 + longCount * 0.55 + sokuonCount * 0.45) * 1.15,
				pause: 0,
			});
		} else {
			tokens.push({
				kind: isJaLine ? 'kanji' : 'zh', text, start_char, end_char,
				weight: isJaLine ? 2.0 * 1.15 : getZhCharWeight(text),
				pause: 0,
			});
		}
	}
	if (isJaLine && tokens.some((t) => t.kind === 'kanji')) {
		estimateJapaneseMoraWeights(tokens, romanLyric);
	}
	if (!tokens.length) return { tokens: [], totalWeight: 0 };
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		const gapEnd = i + 1 < tokens.length ? tokens[i + 1].start_char : raw.length;
		const gap = raw.slice(t.end_char, gapEnd);
		if (i < tokens.length - 1) {
			if (t.kind === 'en' && EN_FUNCTION_WORDS.has(t.text.toLowerCase())) {
				t.weight *= 0.74;
			} else if (t.kind === 'zh' && ZH_LIGHT_PARTICLES.has(t.text) && !/[…~～!！?？]/.test(gap)) {
				t.weight *= 0.78;
			}
			if (/[,，、;；]/.test(gap)) {
				t.weight += 0.16;
				t.pause += 0.36;
			} else if (/[.。!！?？…~～]/.test(gap)) {
				t.weight += 0.22;
				t.pause += 0.50;
			} else if (/\s/.test(gap)) {
				t.weight += 0.04;
				t.pause += 0.10;
			}
		}
	}
	// Phrase-final lengthening on the last token.
	tokens[tokens.length - 1].weight *= 1.25;
	const totalWeight = tokens.reduce((sum, t) => sum + t.weight + (t.pause || 0), 0) || 1;
	return { tokens, totalWeight };
};

const estimateSongTempo = (jobs, songLang) => {
	const rates = [];
	for (const job of jobs || []) {
		if (job.isLastLine || !(job.length >= 800) || !(job.length <= 10000)) continue;
		const { totalWeight } = tokenizeLineForPrediction(job.text, { lang: songLang, romanLyric: job.romanLyric });
		if (!(totalWeight > 0)) continue;
		const rate = job.length / totalWeight;
		if (rate >= 120 && rate <= 750) rates.push(rate);
	}
	if (rates.length < 3) return 380;
	rates.sort((a, b) => a - b);
	const mid = Math.floor(rates.length / 2);
	const median = rates.length % 2 ? rates[mid] : (rates[mid - 1] + rates[mid]) / 2;
	return Math.max(180, Math.min(620, median));
};

const estimateLocalTempos = (jobs, songLang) => {
	const map = new Map();
	if (!Array.isArray(jobs) || !jobs.length) return map;
	const globalRate = estimateSongTempo(jobs, songLang);
	const ordered = jobs.slice().sort((a, b) => (a.start - b.start) || (a.idx - b.idx));
	const rates = ordered.map((job) => {
		if (job.isLastLine || !(job.length >= 800) || !(job.length <= 10000)) return null;
		const { totalWeight } = tokenizeLineForPrediction(job.text, { lang: songLang, romanLyric: job.romanLyric });
		if (!(totalWeight > 0)) return null;
		const rate = job.length / totalWeight;
		return (rate >= 120 && rate <= 750) ? rate : null;
	});
	for (let i = 0; i < ordered.length; i += 1) {
		const win = [];
		for (let j = Math.max(0, i - 3); j <= Math.min(ordered.length - 1, i + 3); j += 1) {
			if (rates[j] !== null) win.push(rates[j]);
		}
		if (win.length >= 2) {
			win.sort((a, b) => a - b);
			const mid = Math.floor(win.length / 2);
			const localMed = win.length % 2 ? win[mid] : (win[mid - 1] + win[mid]) / 2;
			map.set(ordered[i].idx, Math.max(170, Math.min(620, Math.round(0.6 * localMed + 0.4 * globalRate))));
		} else {
			map.set(ordered[i].idx, globalRate);
		}
	}
	return map;
};

const capPredictedLineLength = (lineLength, totalWeight, msPerWeight = 380) => {
	if (!(lineLength > 0)) return 0;
	const rate = Number(msPerWeight) > 0 ? Math.max(150, Math.min(700, Number(msPerWeight))) : 380;
	const maxVocalMs = Math.min(14000, Math.round(Math.max(2200, totalWeight * rate * 1.45 + 600)));
	return Math.min(lineLength, maxVocalMs);
};

const predictLineAlignment = (originalText, lineStart, lineLength, opts = {}) => {
	const raw = String(originalText ?? '');
	if (!raw || !(lineLength > 0)) return [];
	const { tokens, totalWeight } = tokenizeLineForPrediction(raw, opts);
	if (!tokens.length) return [];
	const msPerWeight = Number(opts?.msPerWeight) > 0 ? Math.max(150, Math.min(700, Number(opts.msPerWeight))) : 380;
	const cappedLen = capPredictedLineLength(lineLength, totalWeight, msPerWeight);
	const rawDensity = lineLength / totalWeight;
	const isFastLine = rawDensity < msPerWeight * 0.88 || isRapLine(raw, lineLength);
	const onset = isFastLine ? Math.min(30, Math.round(cappedLen * 0.02)) : Math.min(80, Math.round(cappedLen * 0.04));
	const effectiveLen = Math.max(Math.min(cappedLen, 200), Math.min(cappedLen, Math.round(cappedLen * 0.94)));
	const availMs = Math.max(tokens.length, effectiveLen - onset);
	const out = [];

	if (tokens.length >= 2) {
		const lastTok = tokens[tokens.length - 1];
		const bodyTokens = tokens.slice(0, -1);
		const bodyWeight = bodyTokens.reduce((sum, t) => sum + t.weight + (t.pause || 0), 0) || 1;
		const naturalBodyMs = Math.round(bodyWeight * msPerWeight * 1.12);
		const naturalTailMs = Math.round(lastTok.weight * msPerWeight * 1.15);
		const useTailConcentration = availMs > naturalBodyMs + naturalTailMs * 1.25;
		if (useTailConcentration) {
			const bodyMs = Math.min(availMs - Math.max(120, Math.round(naturalTailMs * 0.6)), naturalBodyMs);
			const tailMs = Math.min(availMs - bodyMs, Math.min(2400, Math.max(Math.round(naturalTailMs * 1.8), 600)));
			const bodyEndLimit = lineStart + onset + Math.max(bodyTokens.length, bodyMs);
			const spanEndLimit = bodyEndLimit + Math.max(1, tailMs);
			let acc = 0;
			let prevEnd = lineStart + onset;
			for (let i = 0; i < bodyTokens.length; i++) {
				const t = bodyTokens[i];
				const pause = t.pause || 0;
				const startMs = Math.max(prevEnd, Math.round(lineStart + onset + bodyMs * (acc / bodyWeight)));
				const endAcc = acc + t.weight;
				const rawEnd = Math.round(lineStart + onset + bodyMs * (endAcc / bodyWeight));
				const clampedStart = Math.min(Math.max(lineStart, bodyEndLimit - (bodyTokens.length - i)), startMs);
				const clampedEnd = Math.max(clampedStart + 1, Math.min(bodyEndLimit, rawEnd));
				prevEnd = clampedEnd;
				acc = endAcc + pause;
				out.push({ start_char: t.start_char, end_char: t.end_char, start_ms: clampedStart, end_ms: clampedEnd });
			}
			const lastStart = Math.max(prevEnd, bodyEndLimit);
			const lastEnd = Math.max(lastStart + 1, spanEndLimit);
			out.push({ start_char: lastTok.start_char, end_char: lastTok.end_char, start_ms: lastStart, end_ms: lastEnd });
			return out;
		}
	}

	// Adaptive final-token weight for normal vs fast lines.
	const effWeights = tokens.map((t, i) => (
		i === tokens.length - 1 ? t.weight * (isFastLine ? 0.90 : 1.06) : t.weight
	));
	const effTotal = tokens.reduce((sum, t, i) => sum + effWeights[i] + (t.pause || 0), 0) || 1;
	const spanEndLimit = lineStart + effectiveLen;
	let acc = 0;
	let prevEnd = lineStart + onset;
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		const w = effWeights[i];
		const pause = t.pause || 0;
		const startMs = Math.max(prevEnd, Math.round(lineStart + onset + availMs * (acc / effTotal)));
		const endAcc = acc + w;
		const rawEnd = i === tokens.length - 1
			? spanEndLimit
			: Math.round(lineStart + onset + availMs * (endAcc / effTotal));
		const clampedStart = Math.min(Math.max(lineStart, spanEndLimit - (tokens.length - i)), startMs);
		const clampedEnd = Math.max(clampedStart + 1, Math.min(spanEndLimit, rawEnd));
		prevEnd = clampedEnd;
		acc = endAcc + pause;
		out.push({ start_char: t.start_char, end_char: t.end_char, start_ms: clampedStart, end_ms: clampedEnd });
	}
	return out;
};

const calibrateLineWithAudioEnvelope = (samples, lineStart, lineLength, spans, sampleRate = 48000) => {
	if (!samples || !samples.length || samples.length < 4800 || !(lineLength >= 300) || !Array.isArray(spans) || !spans.length) {
		return null;
	}
	const step = Math.max(1, Math.round(sampleRate / 16000));
	const effSr = sampleRate / step;
	const frameLen = Math.max(1, Math.round(effSr * 0.02)); // 20ms frames
	const isInt16 = samples instanceof Int16Array;
	const scale = isInt16 ? 1 / 32768 : 1;
	// 1-pole vocal band-pass (~300Hz HPF + ~3400Hz LPF at 16kHz)
	const alphaHP = 0.89;
	const alphaLP = 0.57;
	let prevX = 0;
	let prevHP = 0;
	let prevLP = 0;
	const energies = [];
	let sumSq = 0;
	let count = 0;
	for (let i = 0; i < samples.length; i += step) {
		const x = samples[i] * scale;
		const hp = alphaHP * (prevHP + x - prevX);
		prevX = x;
		prevHP = hp;
		const lp = prevLP + alphaLP * (hp - prevLP);
		prevLP = lp;
		sumSq += lp * lp;
		count += 1;
		if (count === frameLen) {
			energies.push(Math.sqrt(sumSq / count));
			sumSq = 0;
			count = 0;
		}
	}
	if (energies.length < 6) return null;
	const sorted = energies.slice().sort((a, b) => a - b);
	const p15 = sorted[Math.floor((sorted.length - 1) * 0.15)];
	const p90 = sorted[Math.floor((sorted.length - 1) * 0.90)];
	if (p90 < 0.008 || (p90 / Math.max(p15, 1e-6)) < 1.65) return null;
	const thr = p15 + (p90 - p15) * 0.22;
	let onIdx = -1;
	let offIdx = -1;
	for (let i = 0; i < energies.length - 1; i += 1) {
		if (energies[i] >= thr && energies[i + 1] >= thr) {
			if (onIdx === -1) onIdx = i;
			offIdx = i + 1;
		}
	}
	if (onIdx < 0 || offIdx <= onIdx) return null;
	const detectedOnsetMs = Math.max(0, Math.min(1200, Math.round(lineLength * 0.35), onIdx * 20));
	const detectedOffsetMs = Math.min(lineLength, Math.max(detectedOnsetMs + 300, (offIdx + 1) * 20));
	const newSpan = detectedOffsetMs - detectedOnsetMs;
	if (newSpan < Math.max(300, spans.length * 40)) return null;

	const oldStart = Number(spans[0].start_ms);
	const oldEnd = Number(spans[spans.length - 1].end_ms);
	const oldSpan = Math.max(1, oldEnd - oldStart);
	const targetStart = lineStart + detectedOnsetMs;
	const targetEnd = lineStart + detectedOffsetMs;
	const out = [];
	let prevEnd = targetStart;
	for (let i = 0; i < spans.length; i += 1) {
		const s = spans[i];
		const rStart = Math.max(0, Math.min(1, (Number(s.start_ms) - oldStart) / oldSpan));
		const rEnd = Math.max(rStart, Math.min(1, (Number(s.end_ms) - oldStart) / oldSpan));
		const rawStart = Math.round(targetStart + newSpan * rStart);
		const rawEnd = i === spans.length - 1 ? targetEnd : Math.round(targetStart + newSpan * rEnd);
		const clampedStart = Math.min(Math.max(prevEnd, rawStart), targetEnd - (spans.length - i));
		const clampedEnd = Math.max(clampedStart + 1, Math.min(targetEnd - (spans.length - 1 - i), rawEnd));
		prevEnd = clampedEnd;
		out.push({
			start_char: s.start_char,
			end_char: s.end_char,
			start_ms: clampedStart,
			end_ms: clampedEnd,
		});
	}
	return out;
};

const IGNORED_LYRIC_CHAR_RE = (() => {
	try {
		return /[\s\p{P}\p{S}]/u;
	} catch (_) {
		return /\s/;
	}
})();

const extractNormalizedCharSpans = (text) => {
	const str = String(text ?? '');
	const out = [];
	for (let i = 0; i < str.length; ) {
		const cp = str.codePointAt(i);
		const len = cp > 0xffff ? 2 : 1;
		const ch = str.slice(i, i + len);
		if (!IGNORED_LYRIC_CHAR_RE.test(ch)) {
			out.push({ ch: ch.toLowerCase(), start: i, end: i + len });
		}
		i += len;
	}
	return out;
};

const normalizeLyricKey = (text) => {
	try {
		return String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
	} catch (_) {
		return String(text ?? '').toLowerCase().replace(/\s+/g, '');
	}
};

const projectChorusTemplate = (srcJob, srcAligned, targetJob) => {
	if (!Array.isArray(srcAligned) || !srcAligned.length || !(srcJob.length > 0) || !(targetJob.length > 0)) return null;
	const srcText = String(srcJob.text ?? '');
	const targetText = String(targetJob.text ?? '');
	const isExact = srcText === targetText;
	let srcNorm = null;
	let targetNorm = null;
	if (!isExact) {
		srcNorm = extractNormalizedCharSpans(srcText);
		targetNorm = extractNormalizedCharSpans(targetText);
		if (!srcNorm.length || srcNorm.length !== targetNorm.length) return null;
		for (let k = 0; k < srcNorm.length; k += 1) {
			if (srcNorm[k].ch !== targetNorm[k].ch) return null;
		}
	}
	const targetEnd = targetJob.start + targetJob.length;
	const srcFirstStart = Number(srcAligned[0].start_ms);
	const srcLastEnd = Number(srcAligned[srcAligned.length - 1].end_ms);
	const srcVocalSpan = Math.max(200, srcLastEnd - srcFirstStart);
	const srcOnset = Math.min(500, Math.max(0, srcFirstStart - srcJob.start));
	const hasTailMismatch = (srcJob.length - srcVocalSpan >= 5000)
		|| (targetJob.length - srcVocalSpan >= 5000);
	const baseSrcStart = hasTailMismatch ? srcFirstStart : srcJob.start;
	const baseSrcLen = hasTailMismatch ? srcVocalSpan : srcJob.length;
	const targetSpan = hasTailMismatch
		? Math.min(Math.max(200, targetJob.length - srcOnset), srcVocalSpan)
		: targetJob.length;
	const baseTargetStart = hasTailMismatch
		? targetJob.start + Math.min(srcOnset, Math.max(0, targetJob.length - targetSpan))
		: targetJob.start;
	const out = [];
	let prevEnd = baseTargetStart;
	let minK = 0;
	for (let i = 0; i < srcAligned.length; i++) {
		const s = srcAligned[i];
		let mappedStart = s.start_char;
		let mappedEnd = s.end_char;
		if (!isExact && Number.isFinite(Number(s.start_char)) && Number.isFinite(Number(s.end_char))) {
			const sc = Number(s.start_char);
			const ec = Number(s.end_char);
			let firstK = -1;
			let lastK = -1;
			for (let k = minK; k < srcNorm.length; k += 1) {
				if (srcNorm[k].end > sc && srcNorm[k].start < ec) {
					if (firstK === -1) firstK = k;
					lastK = k;
				} else if (srcNorm[k].start >= ec) {
					break;
				}
			}
			if (firstK === -1) continue;
			mappedStart = targetNorm[firstK].start;
			mappedEnd = targetNorm[lastK].end;
			minK = lastK + 1;
		}
		const rStart = Math.max(0, Math.min(1, (Number(s.start_ms) - baseSrcStart) / baseSrcLen));
		const rEnd = Math.max(rStart, Math.min(1, (Number(s.end_ms) - baseSrcStart) / baseSrcLen));
		const rawA = Math.round(baseTargetStart + rStart * targetSpan);
		const rawB = Math.round(baseTargetStart + rEnd * targetSpan);
		const a = Math.max(prevEnd, Math.min(targetEnd - 1, rawA));
		const b = Math.max(a + 1, Math.min(targetEnd, rawB));
		prevEnd = b;
		out.push({ start_char: mappedStart, end_char: mappedEnd, start_ms: a, end_ms: b });
	}
	return out.length ? out : null;
};

module.exports = {
	tokenizeLineForPrediction,
	estimateSongTempo,
	estimateLocalTempos,
	capPredictedLineLength,
	predictLineAlignment,
	calibrateLineWithAudioEnvelope,
	normalizeLyricKey,
	projectChorusTemplate,
};
