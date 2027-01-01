'use strict';

// Clean-room MIT binary reader for NPR1 pronunciation tables (nla-pron-v3.bin).
const DIGIT_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const SMALL_KANA = new Set(['ァ', 'ィ', 'ゥ', 'ェ', 'ォ', 'ャ', 'ュ', 'ョ', 'ヮ', 'ヵ', 'ヶ']);
const HAN_CHAR_RE = /[\u3400-\u9fff]/;
const LATIN_WORD_RE = /[A-Za-z0-9][A-Za-z0-9'’]*/g;
const KANA_CHAR_RE = /[\u3040-\u30ffー]/;
const HA_WORD_NEXT = new Set('じずなるしやらねれげくぐがか');
const HE_WORD_NEXT = new Set('やんこ');

const toKatakanaChar = (ch) => {
	const code = ch.charCodeAt(0);
	return (code >= 0x3041 && code <= 0x3096) ? String.fromCharCode(code + 0x60) : ch;
};

const toBytes = (input) => {
	if (input instanceof Uint8Array) return input;
	if (input instanceof ArrayBuffer) return new Uint8Array(input);
	if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
	if (input && typeof input.byteLength === 'number') {
		if (input.buffer && typeof input.byteOffset === 'number') {
			return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
		}
		return new Uint8Array(input);
	}
	throw new TypeError('parsePronBin expects an ArrayBuffer or Uint8Array');
};

const readAscii = (bytes, start, len) => {
	let s = '';
	for (let i = 0; i < len; i += 1) s += String.fromCharCode(bytes[start + i]);
	return s;
};

const readUtf16Le = (bytes, start, codeUnits) => {
	let s = '';
	for (let i = 0; i < codeUnits; i += 1) {
		const p = start + i * 2;
		s += String.fromCharCode(bytes[p] | (bytes[p + 1] << 8));
	}
	return s;
};

const decodeLow8Kana = (bytes, start, len) => {
	let s = '';
	for (let i = 0; i < len; i += 1) {
		const b = bytes[start + i];
		s += b === 0 ? '^' : String.fromCharCode(0x3000 | b);
	}
	return s;
};

const splitMoras = (katakana) => katakana.match(/.[ァィゥェォャュョヮー]*/g) || [];

const parsePronBin = (buffer) => {
	const bytes = toBytes(buffer);
	if (bytes.length < 8) {
		throw new Error('NPR1 buffer too small');
	}
	const magic = readAscii(bytes, 0, 4);
	if (magic !== 'NPR1') {
		throw new Error(`Invalid pronunciation table magic: ${magic}`);
	}

	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let pos = 4;

	const readU32 = () => {
		if (pos + 4 > bytes.length) {
			throw new Error('NPR1 buffer truncated (u32)');
		}
		const v = view.getUint32(pos, true);
		pos += 4;
		return v;
	};
	const readBlob = () => {
		const len = readU32();
		if (len > bytes.length - pos) {
			throw new Error('NPR1 buffer truncated (blob)');
		}
		const start = pos;
		pos += len;
		return { start, len };
	};
	const checkCount = (name, value, max) => {
		if (value > max) {
			throw new Error(`NPR1 invalid ${name} count: ${value}`);
		}
		return value;
	};

	// --- Chinese section ---
	const numSyl = checkCount('syllable', readU32(), 100000);
	const sylBlob = readBlob();
	const sylTable = new Array(numSyl);
	let sp = sylBlob.start;
	const sylEnd = sylBlob.start + sylBlob.len;
	for (let i = 0; i < numSyl; i += 1) {
		if (sp >= sylEnd) throw new Error('NPR1 syllable table truncated');
		const slen = bytes[sp++];
		if (sp + slen > sylEnd) throw new Error('NPR1 syllable entry truncated');
		const ids = new Uint8Array(slen);
		for (let j = 0; j < slen; j += 1) ids[j] = bytes[sp++];
		sylTable[i] = ids;
	}
	const hanCount = 0xA000 - 0x3400;
	if (pos + hanCount * 2 > bytes.length) {
		throw new Error('NPR1 han table truncated');
	}
	const hanTable = new Uint16Array(hanCount);
	for (let i = 0; i < hanCount; i += 1) {
		hanTable[i] = view.getUint16(pos + i * 2, true);
	}
	pos += hanCount * 2;

	// --- English section ---
	const numEnWords = checkCount('English word', readU32(), 500000);
	const enWordLens = readBlob();
	const enWordsBlob = readBlob();
	const enPhoneLens = readBlob();
	const enPhonesBlob = readBlob();
	if (enWordLens.len < numEnWords || enPhoneLens.len < numEnWords) {
		throw new Error('NPR1 English length table truncated');
	}

	const enWordOffs = new Uint32Array(numEnWords);
	const enPhoneOffs = new Uint32Array(numEnWords);
	let wOff = enWordsBlob.start;
	let pOff = enPhonesBlob.start;
	const wEnd = enWordsBlob.start + enWordsBlob.len;
	const pEnd = enPhonesBlob.start + enPhonesBlob.len;
	for (let i = 0; i < numEnWords; i += 1) {
		enWordOffs[i] = wOff;
		enPhoneOffs[i] = pOff;
		wOff += bytes[enWordLens.start + i];
		pOff += bytes[enPhoneLens.start + i];
		if (wOff > wEnd || pOff > pEnd) {
			throw new Error('NPR1 English table out of bounds');
		}
	}

	const numSpell = checkCount('spell rule', readU32(), 100000);
	const spellBlob = readBlob();
	const spellRules = new Array(numSpell);
	let rp = spellBlob.start;
	const spellEnd = spellBlob.start + spellBlob.len;
	for (let i = 0; i < numSpell; i += 1) {
		if (rp >= spellEnd) throw new Error('NPR1 spell rule table truncated');
		const klen = bytes[rp++];
		if (rp + klen >= spellEnd) throw new Error('NPR1 spell rule key truncated');
		const key = readAscii(bytes, rp, klen);
		rp += klen;
		const vlen = bytes[rp++];
		if (rp + vlen > spellEnd) throw new Error('NPR1 spell rule value truncated');
		const val = Array.from(bytes.subarray(rp, rp + vlen));
		rp += vlen;
		spellRules[i] = [key, val];
	}

	// --- Japanese Kana section (U+30A0..U+30FF) ---
	const kanaBlob = readBlob();
	const kanaTable = new Array(96);
	let kp = kanaBlob.start;
	const kanaEnd = kanaBlob.start + kanaBlob.len;
	for (let i = 0; i < 96; i += 1) {
		if (kp >= kanaEnd) throw new Error('NPR1 kana table truncated');
		const klen = bytes[kp++];
		if (kp + klen > kanaEnd) throw new Error('NPR1 kana entry truncated');
		kanaTable[i] = Array.from(bytes.subarray(kp, kp + klen));
		kp += klen;
	}
	const vowelsBlob = readBlob();
	const vowelSet = new Set(bytes.subarray(vowelsBlob.start, vowelsBlob.start + vowelsBlob.len));
	const jSibBlob = readBlob();
	const jPhone = jSibBlob.len > 0 ? bytes[jSibBlob.start] : -1;
	const sibSet = new Set(bytes.subarray(jSibBlob.start + 1, jSibBlob.start + jSibBlob.len));

	// --- Japanese Kanji reading table (optional trailing section) ---
	const jaKanjiMap = new Map();
	if (pos + 4 <= bytes.length) {
		const numJa = checkCount('Japanese kanji', readU32(), 500000);
		if (numJa > 0 && pos + 4 <= bytes.length) {
			const jaLenBlob = readBlob();
			const jaKeyBlob = readBlob();
			const jaFollowBlob = readBlob();
			const jaReadLenBlob = readBlob();
			const jaReadBlob = readBlob();
			const jaWeightBlob = readBlob();
			if (jaLenBlob.len < numJa || jaReadLenBlob.len < numJa || jaWeightBlob.len < numJa) {
				throw new Error('NPR1 Japanese length/weight table truncated');
			}

			let kPos = jaKeyBlob.start;
			let fPos = jaFollowBlob.start;
			let rPos = jaReadBlob.start;
			const kEnd = jaKeyBlob.start + jaKeyBlob.len;
			const fEnd = jaFollowBlob.start + jaFollowBlob.len;
			const rEnd = jaReadBlob.start + jaReadBlob.len;
			for (let i = 0; i < numJa; i += 1) {
				const lb = bytes[jaLenBlob.start + i];
				const kLen = lb >> 4;
				const fLen = lb & 0x0f;
				const rLen = bytes[jaReadLenBlob.start + i];
				if (kPos + kLen * 2 > kEnd || fPos + fLen > fEnd || rPos + rLen > rEnd) {
					throw new Error('NPR1 Japanese entry out of bounds');
				}
				const kanji = readUtf16Le(bytes, kPos, kLen);
				kPos += kLen * 2;
				const follow = decodeLow8Kana(bytes, fPos, fLen);
				fPos += fLen;
				const reading = decodeLow8Kana(bytes, rPos, rLen);
				rPos += rLen;
				const weight = bytes[jaWeightBlob.start + i];
				let list = jaKanjiMap.get(kanji);
				if (!list) {
					list = [];
					jaKanjiMap.set(kanji, list);
				}
				list.push({ follow, reading, weight });
			}
		}
	}

	const lookupZh = (ch) => {
		if (!ch) return [];
		const code = ch.charCodeAt(0);
		if (code < 0x3400 || code >= 0xA000) return [];
		const sylIdx = hanTable[code - 0x3400];
		if (!sylIdx || sylIdx >= sylTable.length) return [];
		return Array.from(sylTable[sylIdx]);
	};

	const findEnWord = (word) => {
		let lo = 0;
		let hi = numEnWords - 1;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			const start = enWordOffs[mid];
			const len = bytes[enWordLens.start + mid];
			let cmp = 0;
			const minLen = Math.min(len, word.length);
			for (let i = 0; i < minLen; i += 1) {
				const diff = bytes[start + i] - word.charCodeAt(i);
				if (diff !== 0) {
					cmp = diff;
					break;
				}
			}
			if (cmp === 0) cmp = len - word.length;
			if (cmp === 0) {
				const ps = enPhoneOffs[mid];
				const pl = bytes[enPhoneLens.start + mid];
				return Array.from(bytes.subarray(ps, ps + pl));
			}
			if (cmp < 0) lo = mid + 1;
			else hi = mid - 1;
		}
		return null;
	};

	const lookupEn = (rawWord) => {
		const w = String(rawWord ?? '').toLowerCase().replace(/’/g, "'");
		if (!w) return [];
		if (/^\d+$/.test(w)) {
			const out = [];
			for (let i = 0; i < w.length; i += 1) {
				const d = findEnWord(DIGIT_WORDS[Number(w[i])]);
				if (d) out.push(...d);
			}
			return out;
		}
		const trimmed = w.replace(/^'+|'+$/g, '');
		const candidates = [w, trimmed];
		if (w.endsWith("in'") || w.endsWith('in')) candidates.push(trimmed + 'g');
		candidates.push(w.replace(/'/g, ''));
		for (const q of candidates) {
			if (!q) continue;
			const hit = findEnWord(q);
			if (hit) return hit;
		}
		// Fallback spelling rules
		let rest = w.replace(/'/g, '');
		const out = [];
		while (rest.length > 0) {
			let matched = false;
			for (let i = 0; i < spellRules.length; i += 1) {
				const [k, v] = spellRules[i];
				if (k && rest.startsWith(k)) {
					out.push(...v);
					rest = rest.slice(k.length);
					matched = true;
					break;
				}
			}
			if (!matched) rest = rest.slice(1);
		}
		return out;
	};

	const kanaToIds = (katakana) => {
		const out = [];
		for (let i = 0; i < katakana.length; i += 1) {
			const ch = katakana[i];
			const code = ch.charCodeAt(0);
			if (code < 0x30A0 || code > 0x30FF) continue;
			let v = kanaTable[code - 0x30A0];
			if (!v || !v.length) continue;
			if (SMALL_KANA.has(ch) && out.length > 0) {
				if (vowelSet.has(out[out.length - 1])) out.pop();
				if (v[0] === jPhone && out.length > 0 && sibSet.has(out[out.length - 1])) {
					v = v.slice(1);
				}
			}
			for (let j = 0; j < v.length; j += 1) out.push(v[j]);
		}
		return out;
	};

	const lookupJaKanjiRun = (kanjiRun, followingHira) => {
		const readings = new Array(kanjiRun.length).fill('');
		let i = 0;
		while (i < kanjiRun.length) {
			let bestLen = 0;
			let bestReading = '';
			const maxL = Math.min(kanjiRun.length - i, 6);
			for (let len = maxL; len >= 1; len -= 1) {
				const piece = kanjiRun.slice(i, i + len);
				const entries = jaKanjiMap.get(piece);
				if (!entries) continue;
				const isEnd = (i + len === kanjiRun.length);
				let bestScore = -1;
				let pick = '';
				for (const e of entries) {
					const followMatch = !e.follow || (e.follow === '^' ? isEnd : (isEnd && followingHira.startsWith(e.follow)));
					if (followMatch && e.weight > bestScore) {
						bestScore = e.weight;
						pick = e.reading;
					}
				}
				if (pick) {
					bestLen = len;
					bestReading = pick;
					break;
				}
			}
			if (bestLen > 0) {
				const moras = splitMoras(bestReading);
				for (let k = 0; k < bestLen; k += 1) {
					const a = Math.floor((moras.length * k) / bestLen);
					const b = Math.floor((moras.length * (k + 1)) / bestLen);
					readings[i + k] = moras.slice(a, b).join('');
				}
				i += bestLen;
			} else {
				i += 1;
			}
		}
		return readings;
	};

	const textToUnits = (rawText, lang = 'zh') => {
		const text = String(rawText ?? '');
		if (!text) return [];
		const isJa = lang === 'ja';
		const units = [];

		// Pre-index Latin words so each word maps cleanly to a single unit
		const latinSpans = [];
		LATIN_WORD_RE.lastIndex = 0;
		let lm;
		while ((lm = LATIN_WORD_RE.exec(text)) !== null) {
			latinSpans.push({ start: lm.index, end: lm.index + lm[0].length, text: lm[0] });
		}
		let latinPtr = 0;

		let i = 0;
		while (i < text.length) {
			if (latinPtr < latinSpans.length && i === latinSpans[latinPtr].start) {
				const sp = latinSpans[latinPtr++];
				units.push({
					start_char: sp.start,
					end_char: sp.end,
					text: sp.text,
					phones: lookupEn(sp.text),
				});
				i = sp.end;
				continue;
			}

			const ch = text[i];
			if (HAN_CHAR_RE.test(ch)) {
				if (isJa && jaKanjiMap.size > 0) {
					let runEnd = i + 1;
					while (runEnd < text.length && HAN_CHAR_RE.test(text[runEnd])) runEnd += 1;
					let hiraEnd = runEnd;
					while (hiraEnd < text.length && text.charCodeAt(hiraEnd) >= 0x3041 && text.charCodeAt(hiraEnd) <= 0x3096) hiraEnd += 1;
					const kanjiRun = text.slice(i, runEnd);
					const followHira = text.slice(runEnd, hiraEnd);
					const readings = lookupJaKanjiRun(kanjiRun, followHira);
					for (let k = 0; k < kanjiRun.length; k += 1) {
						const phones = readings[k] ? kanaToIds(readings[k]) : lookupZh(kanjiRun[k]);
						units.push({
							start_char: i + k,
							end_char: i + k + 1,
							text: kanjiRun[k],
							phones,
						});
					}
					i = runEnd;
					continue;
				}
				units.push({
					start_char: i,
					end_char: i + 1,
					text: ch,
					phones: lookupZh(ch),
				});
				i += 1;
				continue;
			}

			if (KANA_CHAR_RE.test(ch)) {
				let kEnd = i + 1;
				while (kEnd < text.length && (SMALL_KANA.has(text[kEnd]) || text[kEnd] === 'ー')) {
					kEnd += 1;
				}
				let kata = '';
				for (let p = i; p < kEnd; p += 1) {
					const c = text[p];
					const prev = p > 0 ? text[p - 1] : ' ';
					const next = p + 1 < text.length ? text[p + 1] : ' ';
					if (c === 'は' && (HAN_CHAR_RE.test(prev) || !HA_WORD_NEXT.has(next))) {
						kata += 'ワ';
					} else if (c === 'へ' && prev !== ' ' && !HE_WORD_NEXT.has(next)) {
						kata += 'エ';
					} else {
						kata += toKatakanaChar(c);
					}
				}
				units.push({
					start_char: i,
					end_char: kEnd,
					text: text.slice(i, kEnd),
					phones: kanaToIds(kata),
				});
				i = kEnd;
				continue;
			}

			i += 1;
		}
		return units;
	};

	return {
		lookupZh,
		lookupEn,
		lookupKana: (str) => kanaToIds(Array.from(String(str ?? ''), toKatakanaChar).join('')),
		textToUnits,
		stats: {
			zhSyllables: numSyl,
			enWords: numEnWords,
			spellRules: numSpell,
			jaKanjiKeys: jaKanjiMap.size,
		},
	};
};

module.exports = {
	parsePronBin,
};
