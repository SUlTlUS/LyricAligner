'use strict';

const {
	MIN_LINE_LENGTH_MS,
	MAX_LINE_LENGTH_MS,
	LA_EVENTS,
	runtimeState,
	isEnabled,
	interceptApiEnabled,
	amllEnabled,
	crossPlatformEnabled,
	autoBestLyricsEnabled,
	enSyllablesEnabled,
	getPriorityOrder,
	getBestMatchPriority,
	emitLyricAlignerEvent,
} = require('./config');
const {
	extractAlignableText,
	isMetadataLyricLine,
	detectSongLanguage,
	buildHubertFaYrc,
	parseSimpleLrc,
} = require('./lyric-utils');
const {
	estimateSongTempo,
	estimateLocalTempos,
	predictLineAlignment,
	normalizeLyricKey,
	projectChorusTemplate,
} = require('./phoneme-predict');
const {
	timingKey,
	loadTimings,
	loadLegacyTimings,
	loadCurrentVersionTimingsByTime,
} = require('./cache');
const {
	INTERCEPT_BEST_TIMEOUT_MS,
	getAmllCacheEntry,
	fetchAmllTtmlLyrics,
} = require('./sources/amll');
const {
	getTrackMetaForFallback,
	makeExternalCacheKey,
	getExternalPlatformCacheEntry,
} = require('./sources/external-common');
const { fetchKugouKrcLyrics } = require('./sources/kugou');
const { fetchQqQrcLyrics } = require('./sources/qq');
const {
	scoreWordLyricCandidate,
	selectBestWordLyricCandidate,
	resolveBestWordLyric,
} = require('./sources/best-match');
const {
	skippedWordLyricSongs,
	notifyExternalWordLyrics,
	alignLyrics,
} = require('./aligner');

const LYRIC_API_URL_RE = /(?:^|\/)(?:e|we)?api\/(?:song\/lyric(?:\/v1)?|cloud\/lyric\/get)(?:\?|$)/i;

const extractSongIdFromLyricUrl = (url) => {
	const m = String(url ?? '').match(/[?&](?:id|songId)=([1-9]\d*)(?:&|$)/i);
	return m ? m[1] : '';
};

const attachRomaLines = (lines, romaText) => {
	if (!romaText || !lines.length) return;
	const romaLines = parseSimpleLrc(romaText);
	if (!romaLines.length) return;
	let rIdx = 0;
	for (const line of lines) {
		while (rIdx + 1 < romaLines.length && romaLines[rIdx + 1].time <= line.time + 300) {
			if (Math.abs(romaLines[rIdx + 1].time - line.time) <= Math.abs(romaLines[rIdx].time - line.time)) {
				rIdx += 1;
			} else {
				break;
			}
		}
		const candidate = romaLines[rIdx];
		if (candidate && Math.abs(candidate.time - line.time) <= 300) {
			line.romanLyric = candidate.originalLyric;
		}
	}
};

const injectYrcIntoApiResponse = (url, data, { allowOverrideOfficial = false } = {}) => {
	try {
		if (!data || typeof data !== 'object' || !LYRIC_API_URL_RE.test(String(url ?? ''))) {
			return { data, modified: false };
		}
		const existingYrc = typeof data.yrc === 'string' ? data.yrc : data?.yrc?.lyric;
		if (!allowOverrideOfficial && typeof existingYrc === 'string' && existingYrc.trim()) {
			return { data, modified: false };
		}
		const isPlainCloud = typeof data.lrc === 'string';
		const lrcText = isPlainCloud ? data.lrc : data?.lrc?.lyric;
		if (typeof lrcText !== 'string' || !lrcText.trim()) {
			return { data, modified: false };
		}
		const lines = parseSimpleLrc(lrcText);
		if (!lines.length) return { data, modified: false };
		const romaText = (typeof data?.yromalrc === 'string' ? data.yromalrc : data?.yromalrc?.lyric)
			|| (typeof data?.romalrc === 'string' ? data.romalrc : data?.romalrc?.lyric)
			|| '';
		attachRomaLines(lines, romaText);

		const songId = extractSongIdFromLyricUrl(url);
		const songLang = detectSongLanguage(lines);
		const trackDurMs = Number(getTrackMetaForFallback(songId, data)?.durationMs) || 0;
		const fingerprint = lines.map((l) => `${l?.time ?? 0}:${l?.originalLyric ?? ''}`).join('|');
		const jobs = [];
		for (let idx = 0; idx < lines.length; idx++) {
			const line = lines[idx];
			const text = extractAlignableText(line?.originalLyric);
			if (!text) continue;
			const start = Math.max(0, Math.round(Number(line.time) || 0));
			if (isMetadataLyricLine(text, { idx, timeMs: start })) continue;
			const isLastLine = idx === lines.length - 1;
			const raw = isLastLine && trackDurMs > start
				? Math.min(15000, trackDurMs - start)
				: (Number(line.duration) > 0 ? Number(line.duration) : 4000);
			if (!Number.isFinite(raw) || raw < MIN_LINE_LENGTH_MS) continue;
			jobs.push({
				idx,
				start,
				length: Math.min(MAX_LINE_LENGTH_MS, Math.round(raw)),
				text,
				isLastLine,
				romanLyric: typeof line.romanLyric === 'string' ? line.romanLyric.trim() : '',
			});
		}
		if (!jobs.length) return { data, modified: false };

		const jobsByIndex = new Map(jobs.map((j) => [j.idx, j]));
		const bestMap = new Map();
		let currentHits = 0;
		let legacyHits = 0;
		if (songId) {
			const enSylTag = enSyllablesEnabled() ? ':ensyl' : ':enword';
			const key = timingKey(songId, fingerprint + JSON.stringify(jobs.map((j) => j.length)) + enSylTag);
			const cache = loadTimings(key);
			for (const job of jobs) {
				const row = cache.get(job.idx);
				if (Array.isArray(row) && row.length) {
					bestMap.set(job.idx, row);
					currentHits += 1;
					const normKey = normalizeLyricKey(job.text);
					if (normKey.length >= 2) {
						for (const other of jobs) {
							if (other.idx === job.idx || bestMap.has(other.idx)) continue;
							if (normalizeLyricKey(other.text) !== normKey) continue;
							const projected = projectChorusTemplate(job, row, other);
							if (projected) bestMap.set(other.idx, projected);
						}
					}
				}
			}
			if (currentHits < jobs.length) {
				const byTime = loadCurrentVersionTimingsByTime(songId, key, jobs);
				for (const job of jobs) {
					if (bestMap.has(job.idx)) continue;
					const row = byTime.get(job.idx);
					if (!Array.isArray(row) || !row.length) continue;
					bestMap.set(job.idx, row);
					currentHits += 1;
					const normKey = normalizeLyricKey(job.text);
					if (normKey.length >= 2) {
						for (const other of jobs) {
							if (other.idx === job.idx || bestMap.has(other.idx)) continue;
							if (normalizeLyricKey(other.text) !== normKey) continue;
							const projected = projectChorusTemplate(job, row, other);
							if (projected) bestMap.set(other.idx, projected);
						}
					}
				}
			}
			if (currentHits < jobs.length) {
				const legacy = loadLegacyTimings(songId, key, jobsByIndex);
				for (const [idx, row] of legacy.map) {
					if (!bestMap.has(idx)) {
						bestMap.set(idx, row);
						legacyHits += 1;
					}
				}
			}
		}
		const songMsPerWeight = estimateSongTempo(jobs, songLang);
		const localTempos = estimateLocalTempos(jobs, songLang);
		let predictedHits = 0;
		for (const job of jobs) {
			if (bestMap.has(job.idx)) continue;
			const predicted = predictLineAlignment(job.text, job.start, job.length, {
				lang: songLang,
				romanLyric: job.romanLyric,
				msPerWeight: localTempos.get(job.idx) ?? songMsPerWeight,
			});
			if (predicted.length) {
				bestMap.set(job.idx, predicted);
				predictedHits += 1;
			}
		}
		const rawYrc = buildHubertFaYrc(lines, bestMap);
		if (!rawYrc) return { data, modified: false };
		const jsonCreditLines = lrcText
			.split(/\r?\n/)
			.map((s) => s.trim())
			.filter((s) => /^\{"t":\d+,"c":\[.*\]\}$/.test(s));
		const yrc = jsonCreditLines.length > 0 ? `${jsonCreditLines.join('\n')}\n${rawYrc}` : rawYrc;

		const source = currentHits > 0
			? {
				name: predictedHits > 0 ? 'LyricAligner(模型) / LyricAligner(音素)' : 'LyricAligner(模型)',
				externalAligner: true,
				apiIntercepted: true,
			}
			: legacyHits > 0
				? { name: 'LyricAligner(模型 · 旧版缓存)', externalAligner: true, legacyCache: true, apiIntercepted: true }
				: { name: 'LyricAligner(音素)', externalAligner: true, predicted: true, apiIntercepted: true };

		const patched = {
			...data,
			yrc: isPlainCloud ? yrc : { version: 1, lyric: yrc },
			source,
		};
		if (currentHits < jobs.length && /^[1-9]\d*$/.test(songId) && runtimeState.activeInterceptSongId !== songId
			&& !window.rnpSupportsAudibleClock && !skippedWordLyricSongs.has(String(songId))
			&& typeof window.setTimeout === 'function') {
			runtimeState.activeInterceptSongId = songId;
			window.setTimeout(() => {
				if (!isEnabled() || !interceptApiEnabled() || skippedWordLyricSongs.has(String(songId))) {
					runtimeState.activeInterceptSongId = '';
					return;
				}
				if (runtimeState.lastBridgeSongId === String(songId)) return;
				const curSrc = window.currentLyrics?.songId === String(songId)
					? window.currentLyrics?.contributors?.lyricSource
					: null;
				if (curSrc && !curSrc.externalAligner) return;
				if (runtimeState.activeInterceptAbort) runtimeState.activeInterceptAbort.abort();
				const controller = new AbortController();
				runtimeState.activeInterceptAbort = controller;
				alignLyrics({
					songId,
					lines,
					signal: controller.signal,
					_fromIntercept: true,
					onUpdate: (payload) => {
						if (controller.signal.aborted || runtimeState.activeInterceptSongId !== songId) return;
						if (typeof window.onProcessLyrics === 'function' && payload?.yrc?.lyric) {
							window.onProcessLyrics({
								...data,
								yrc: isPlainCloud ? payload.yrc.lyric : payload.yrc,
								source: payload.source,
							}, songId);
						}
					},
				}).catch(() => {});
			}, 150);
		}
		return { data: patched, modified: true };
	} catch (_) {
		return { data, modified: false };
	}
};

const mergeExternalWordPayloadIntoApiResponse = (data, payload, { allowOverrideOfficial = false } = {}) => {
	if (!data || typeof data !== 'object' || !payload?.yrc?.lyric) {
		return { data, modified: false };
	}
	const existingYrc = typeof data.yrc === 'string' ? data.yrc : data?.yrc?.lyric;
	if (!allowOverrideOfficial && typeof existingYrc === 'string' && existingYrc.trim()) {
		return { data, modified: false };
	}
	const isPlainCloud = typeof data.lrc === 'string';
	const hasLrc = Boolean((isPlainCloud ? data.lrc : data?.lrc?.lyric)?.trim());
	const hasTlyric = Boolean((typeof data.tlyric === 'string' ? data.tlyric : data?.tlyric?.lyric)?.trim()
		|| data?.ytlrc?.lyric?.trim() || data?.ttlrc?.lyric?.trim());
	const hasRoma = Boolean((typeof data.romalrc === 'string' ? data.romalrc : data?.romalrc?.lyric)?.trim()
		|| data?.yromalrc?.lyric?.trim());
	const patched = {
		...data,
		yrc: isPlainCloud ? payload.yrc.lyric : { version: 1, lyric: payload.yrc.lyric },
		...(!hasLrc && payload.lrc?.lyric ? { lrc: isPlainCloud ? payload.lrc.lyric : payload.lrc } : {}),
		...(!hasTlyric && payload.tlyric?.lyric ? { tlyric: isPlainCloud ? payload.tlyric.lyric : payload.tlyric } : {}),
		...(!hasRoma && payload.romalrc?.lyric ? { romalrc: isPlainCloud ? payload.romalrc.lyric : payload.romalrc } : {}),
		source: payload.source || { name: 'External', externalAligner: true },
	};
	return { data: patched, modified: true };
};

const mergeAmllIntoApiResponse = (data, amllPayload, { allowOverrideOfficial = false } = {}) => {
	if (!data || typeof data !== 'object' || !amllPayload?.yrc?.lyric) {
		return { data, modified: false };
	}
	const existingYrc = typeof data.yrc === 'string' ? data.yrc : data?.yrc?.lyric;
	if (!allowOverrideOfficial && typeof existingYrc === 'string' && existingYrc.trim()) {
		return { data, modified: false };
	}
	const isPlainCloud = typeof data.lrc === 'string';
	const hasLrc = Boolean((isPlainCloud ? data.lrc : data?.lrc?.lyric)?.trim());
	const hasTlyric = Boolean((typeof data.tlyric === 'string' ? data.tlyric : data?.tlyric?.lyric)?.trim()
		|| data?.ytlrc?.lyric?.trim() || data?.ttlrc?.lyric?.trim());
	const hasRoma = Boolean((typeof data.romalrc === 'string' ? data.romalrc : data?.romalrc?.lyric)?.trim()
		|| data?.yromalrc?.lyric?.trim());
	const useAmllTlyric = Boolean(amllPayload.tlyric?.lyric) && !hasTlyric;
	const useAmllRoma = Boolean(amllPayload.romalrc?.lyric) && !hasRoma;
	const patched = {
		...data,
		yrc: isPlainCloud ? amllPayload.yrc.lyric : { version: 1, lyric: amllPayload.yrc.lyric },
		...(!hasLrc && amllPayload.lrc?.lyric ? { lrc: isPlainCloud ? amllPayload.lrc.lyric : amllPayload.lrc } : {}),
		...(useAmllTlyric ? { tlyric: isPlainCloud ? amllPayload.tlyric.lyric : amllPayload.tlyric } : {}),
		...(useAmllRoma ? { romalrc: isPlainCloud ? amllPayload.romalrc.lyric : amllPayload.romalrc } : {}),
		...(amllPayload.amllRaw ? { amllRaw: amllPayload.amllRaw } : {}),
		source: { name: 'AMLL TTML DB' },
	};
	return { data: patched, modified: true };
};

const installApiInterceptors = () => {
	if (window.__lyricAlignerApiHooked) return;
	window.__lyricAlignerApiHooked = true;

	let rawFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
	if (rawFetch) {
		const origFetch = rawFetch;
		window.fetch = async (input, init) => {
			const url = typeof input === 'string' ? input : (input?.url || '');
			const response = await origFetch(input, init);
			if (!isEnabled() || !interceptApiEnabled() || !response?.ok || !LYRIC_API_URL_RE.test(String(url))) {
				return response;
			}
			try {
				const json = await response.clone().json();
				const existingYrc = typeof json?.yrc === 'string' ? json.yrc : json?.yrc?.lyric;
				const hasOfficialYrc = typeof existingYrc === 'string' && existingYrc.trim().length > 0;
				const songId = extractSongIdFromLyricUrl(url);
				const order = getPriorityOrder();
				const reqSignal = init?.signal || (input && typeof input === 'object' ? input.signal : undefined);
				if (reqSignal?.aborted) return response;
				let patched = null;
				let modified = false;
				if (autoBestLyricsEnabled()) {
					const winner = await resolveBestWordLyric({
						songId,
						rawLyrics: json,
						hasOfficialYrc,
						fetchImpl: origFetch,
						signal: reqSignal,
						timeoutMs: INTERCEPT_BEST_TIMEOUT_MS,
					});
					if (reqSignal?.aborted) return response;
					if (winner?.sourceKey === 'official') return response;
					if (winner?.sourceKey === 'amll' && winner.payload?.yrc?.lyric) {
						notifyExternalWordLyrics(songId, 'AMLL TTML DB');
						const merged = mergeAmllIntoApiResponse(json, winner.payload, { allowOverrideOfficial: true });
						if (merged.modified) {
							patched = merged.data;
							modified = true;
						}
					} else if ((winner?.sourceKey === 'kugou' || winner?.sourceKey === 'qq') && winner.payload?.yrc?.lyric) {
						notifyExternalWordLyrics(songId, winner.payload.source?.name || winner.sourceKey);
						const merged = mergeExternalWordPayloadIntoApiResponse(json, winner.payload, { allowOverrideOfficial: true });
						if (merged.modified) {
							patched = merged.data;
							modified = true;
						}
					} else {
						const injected = injectYrcIntoApiResponse(url, json, { allowOverrideOfficial: true });
						if (injected.modified) {
							patched = injected.data;
							modified = true;
						}
					}
				} else {
					for (const src of order) {
						if (src === 'official') {
							if (hasOfficialYrc) return response;
						} else if (src === 'amll') {
							if (amllEnabled() && songId) {
								const amll = await fetchAmllTtmlLyrics(songId, { fetchImpl: origFetch, signal: reqSignal });
								if (reqSignal?.aborted) return response;
								if (amll?.yrc?.lyric) {
									notifyExternalWordLyrics(songId, 'AMLL TTML DB');
									const merged = mergeAmllIntoApiResponse(json, amll, { allowOverrideOfficial: true });
									if (merged.modified) {
										patched = merged.data;
										modified = true;
										break;
									}
								}
							}
						} else if (src === 'kugou' || src === 'qq') {
							if (crossPlatformEnabled() && songId) {
								const meta = getTrackMetaForFallback(songId, json);
								if (meta?.title) {
									const ext = src === 'kugou'
										? await fetchKugouKrcLyrics(meta, { fetchImpl: origFetch, signal: reqSignal })
										: await fetchQqQrcLyrics(meta, { fetchImpl: origFetch, signal: reqSignal });
									if (reqSignal?.aborted) return response;
									if (ext?.yrc?.lyric) {
										notifyExternalWordLyrics(songId, ext.source?.name || src);
										const merged = mergeExternalWordPayloadIntoApiResponse(json, ext, { allowOverrideOfficial: true });
										if (merged.modified) {
											patched = merged.data;
											modified = true;
											break;
										}
									}
								}
							}
						} else if (src === 'aligner') {
							const injected = injectYrcIntoApiResponse(url, json, { allowOverrideOfficial: true });
							if (injected.modified) {
								patched = injected.data;
								modified = true;
								break;
							}
						}
					}
				}
				if (!modified || typeof Response !== 'function') return response;
				const headers = new Headers(response.headers);
				headers.set('content-type', 'application/json; charset=utf-8');
				headers.delete('content-length');
				headers.delete('content-encoding');
				return new Response(JSON.stringify(patched), {
					status: response.status,
					statusText: response.statusText,
					headers,
				});
			} catch (_) {
				return response;
			}
		};
	}

	if (typeof XMLHttpRequest === 'function' && XMLHttpRequest.prototype) {
		const origOpen = XMLHttpRequest.prototype.open;
		const origSend = XMLHttpRequest.prototype.send;
		XMLHttpRequest.prototype.open = function (method, url, ...rest) {
			this.__laUrl = String(url ?? '');
			return origOpen.call(this, method, url, ...rest);
		};
		XMLHttpRequest.prototype.send = function (...args) {
			const url = this.__laUrl || '';
			if (isEnabled() && interceptApiEnabled() && LYRIC_API_URL_RE.test(url) && !this.__laWrapped) {
				this.__laWrapped = true;
				const xhr = this;
				let cached;
				const compute = () => {
					if (cached !== undefined) return cached;
					cached = null;
					try {
						if (xhr.readyState !== 4 || xhr.status < 200 || xhr.status >= 300) return null;
						const protoText = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText')?.get;
						const protoResp = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'response')?.get;
						const rawText = xhr.responseType === '' || xhr.responseType === 'text'
							? protoText?.call(xhr)
							: (xhr.responseType === 'json' ? JSON.stringify(protoResp?.call(xhr)) : '');
						if (!rawText) return null;
						const json = JSON.parse(rawText);
						const existingYrc = typeof json?.yrc === 'string' ? json.yrc : json?.yrc?.lyric;
						const hasOfficialYrc = typeof existingYrc === 'string' && existingYrc.trim().length > 0;
						const songId = extractSongIdFromLyricUrl(url);
						const order = getPriorityOrder();
						let result = null;
						if (autoBestLyricsEnabled()) {
							const preferredSource = getBestMatchPriority();
							const candidates = [];
							if (hasOfficialYrc) {
								if (preferredSource === 'official' && scoreWordLyricCandidate('official', json, { matchScore: 100 }).highConfidence) {
									return null;
								}
								candidates.push({ sourceKey: 'official', payload: json, matchScore: 100 });
							}
							if (amllEnabled() && songId) {
								const amllEntry = getAmllCacheEntry(songId);
								if (amllEntry.hit) {
									const hit = amllEntry.value;
									if (hit?.yrc?.lyric) {
										candidates.push({ sourceKey: 'amll', payload: hit, matchScore: 100 });
									}
								} else if (rawFetch) {
									fetchAmllTtmlLyrics(songId, { fetchImpl: rawFetch }).catch(() => {});
								}
							}
							if (crossPlatformEnabled() && songId) {
								const meta = getTrackMetaForFallback(songId, json);
								for (const src of ['kugou', 'qq']) {
									const ck = makeExternalCacheKey(src, meta);
									const extEntry = ck ? getExternalPlatformCacheEntry(ck) : { hit: false, value: null };
									if (extEntry.hit) {
										const hit = extEntry.value;
										if (hit?.yrc?.lyric) {
											candidates.push({ sourceKey: src, payload: hit, matchScore: hit.matchScore });
										}
									} else if (meta?.title && rawFetch) {
										(src === 'kugou'
											? fetchKugouKrcLyrics(meta, { fetchImpl: rawFetch })
											: fetchQqQrcLyrics(meta, { fetchImpl: rawFetch })
										).catch(() => {});
									}
								}
							}
							const winner = selectBestWordLyricCandidate(candidates, { preferredSource });
							if (winner?.sourceKey === 'official') return null;
							if (winner?.sourceKey === 'amll' && winner.payload?.yrc?.lyric) {
								notifyExternalWordLyrics(songId, 'AMLL TTML DB');
								result = mergeAmllIntoApiResponse(json, winner.payload, { allowOverrideOfficial: true });
							} else if ((winner?.sourceKey === 'kugou' || winner?.sourceKey === 'qq') && winner.payload?.yrc?.lyric) {
								notifyExternalWordLyrics(songId, winner.payload.source?.name || winner.sourceKey);
								result = mergeExternalWordPayloadIntoApiResponse(json, winner.payload, { allowOverrideOfficial: true });
							} else {
								result = injectYrcIntoApiResponse(url, json, { allowOverrideOfficial: true });
							}
						} else {
							for (const src of order) {
								if (src === 'official') {
									if (hasOfficialYrc) return null;
								} else if (src === 'amll') {
									if (amllEnabled() && songId) {
										const amllEntry = getAmllCacheEntry(songId);
										if (amllEntry.hit) {
											const hit = amllEntry.value;
											if (hit?.yrc?.lyric) {
												notifyExternalWordLyrics(songId, 'AMLL TTML DB');
												result = mergeAmllIntoApiResponse(json, hit, { allowOverrideOfficial: true });
												if (result?.modified) break;
											}
										} else if (rawFetch) {
											fetchAmllTtmlLyrics(songId, { fetchImpl: rawFetch }).catch(() => {});
										}
									}
								} else if (src === 'kugou' || src === 'qq') {
									if (crossPlatformEnabled() && songId) {
										const meta = getTrackMetaForFallback(songId, json);
										const ck = makeExternalCacheKey(src, meta);
										const extEntry = ck ? getExternalPlatformCacheEntry(ck) : { hit: false, value: null };
										if (extEntry.hit) {
											const hit = extEntry.value;
											if (hit?.yrc?.lyric) {
												notifyExternalWordLyrics(songId, hit.source?.name || src);
												result = mergeExternalWordPayloadIntoApiResponse(json, hit, { allowOverrideOfficial: true });
												if (result?.modified) break;
											}
										} else if (meta?.title && rawFetch) {
											(src === 'kugou'
												? fetchKugouKrcLyrics(meta, { fetchImpl: rawFetch })
												: fetchQqQrcLyrics(meta, { fetchImpl: rawFetch })
											).catch(() => {});
										}
									}
								} else if (src === 'aligner') {
									result = injectYrcIntoApiResponse(url, json, { allowOverrideOfficial: true });
									if (result?.modified) break;
								}
							}
						}
						if (!result?.modified) return null;
						cached = { data: result.data, text: JSON.stringify(result.data) };
						return cached;
					} catch (_) {
						return null;
					}
				};
				try {
					const protoText = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText')?.get;
					const protoResp = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'response')?.get;
					Object.defineProperty(xhr, 'responseText', {
						configurable: true,
						get() {
							const hit = compute();
							return hit ? hit.text : protoText?.call(xhr);
						},
					});
					Object.defineProperty(xhr, 'response', {
						configurable: true,
						get() {
							const hit = compute();
							if (!hit) return protoResp?.call(xhr);
							return xhr.responseType === 'json' ? hit.data : hit.text;
						},
					});
				} catch (_) {}
			}
			return origSend.apply(this, args);
		};
	}
};

const resetInterceptState = () => {
	runtimeState.activeInterceptSongId = '';
	runtimeState.activeInterceptAbort?.abort();
	runtimeState.activeInterceptAbort = null;
};

module.exports = {
	injectYrcIntoApiResponse,
	installApiInterceptors,
	resetInterceptState,
};
