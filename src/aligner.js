'use strict';

const {
	AUDIO_EXT_PATTERN,
	MIN_LINE_LENGTH_MS,
	MAX_LINE_LENGTH_MS,
	EMIT_EVERY_N_LINES,
	EMIT_INTERVAL_MS,
	LA_EVENTS,
	runtimeState,
	isEnabled,
	getStore,
	getUnencryptedLocalPath,
	songYrcCache,
	setSongYrcCache,
	showStatus,
	onlineEnabled,
	predictEnabled,
	amllEnabled,
	crossPlatformEnabled,
	autoBestLyricsEnabled,
	enSyllablesEnabled,
	localOnnxEnabled,
	getPriorityOrder,
	emitLyricAlignerEvent,
} = require('./config');
const {
	extractAlignableText,
	isMetadataLyricLine,
	isRapLine,
	detectSongLanguage,
	orderLineIndicesForAlignment,
	buildHubertFaYrc,
} = require('./lyric-utils');
const {
	tokenizeLineForPrediction,
	estimateSongTempo,
	estimateLocalTempos,
	capPredictedLineLength,
	predictLineAlignment,
	calibrateLineWithAudioEnvelope,
	normalizeLyricKey,
	projectChorusTemplate,
} = require('./phoneme-predict');
const {
	timingKey,
	saveTimings,
	loadTimings,
	loadLegacyTimings,
	loadCurrentVersionTimingsByTime,
} = require('./cache');
const { fetchAmllTtmlLyrics } = require('./sources/amll');
const { getTrackMetaForFallback } = require('./sources/external-common');
const { fetchKugouKrcLyrics } = require('./sources/kugou');
const { fetchQqQrcLyrics } = require('./sources/qq');
const { resolveBestWordLyric } = require('./sources/best-match');
const { watchPlayback } = require('./playback-watcher');
const { defaultNeriEngine } = require('./neri/engine');
const { decodeAudioTo16kMono } = require('./neri/browser-loader');

const skippedWordLyricSongs = new Set();
const notifyExternalWordLyrics = (songId, _sourceName = '') => {
	const id = String(songId ?? '').trim();
	if (!id) return;
	skippedWordLyricSongs.add(id);
	while (skippedWordLyricSongs.size > 64) {
		const oldest = skippedWordLyricSongs.values().next().value;
		if (oldest === undefined) break;
		skippedWordLyricSongs.delete(oldest);
	}
	if (runtimeState.activeInterceptSongId === id) {
		runtimeState.activeInterceptSongId = '';
		runtimeState.activeInterceptAbort?.abort();
		runtimeState.activeInterceptAbort = null;
	}
	runtimeState.stopStream();
};

const alignLyrics = async ({ songId, lines, rawLyrics, startLineIndex = 0, signal, onUpdate, _fromIntercept = false } = {}) => {
	if (signal?.aborted) return null;
	if (!isEnabled()) {
		runtimeState.stopStream();
		return null;
	}
	const songIdStr = String(songId ?? '').trim();
	const emitUpdate = (payload) => {
		onUpdate?.(payload);
		if (payload) {
			emitLyricAlignerEvent(LA_EVENTS.LYRICS_UPDATED, {
				songId: songIdStr,
				source: payload.source || null,
				payload,
			});
		}
	};
	if (_fromIntercept && songIdStr && skippedWordLyricSongs.has(songIdStr)) {
		return null;
	}
	const prioOrder = getPriorityOrder();
	const alignerRank = prioOrder.indexOf('aligner');
	const officialRank = prioOrder.indexOf('official');
	const isAmllSrc = rawLyrics?.source?.name === 'AMLL TTML DB';
	const hasOffYrc = Boolean(rawLyrics?.yrc?.lyric?.trim()) && !isAmllSrc && !rawLyrics?.source?.apiIntercepted;
	const useAutoBest = autoBestLyricsEnabled();
	if (useAutoBest && !_fromIntercept) {
		if (isAmllSrc && !rawLyrics?.source?.apiIntercepted) {
			runtimeState.stopStream();
			return null;
		}
		if (!rawLyrics && Array.isArray(lines)
			&& lines.some((l) => Array.isArray(l?.dynamicLyric) && l.dynamicLyric.length > 1)) {
			runtimeState.stopStream();
			return null;
		}
		const winner = await resolveBestWordLyric({
			songId: songIdStr,
			rawLyrics,
			hasOfficialYrc: hasOffYrc,
			signal,
		});
		if (signal?.aborted) return null;
		if (winner?.sourceKey === 'official') {
			runtimeState.stopStream();
			return null;
		}
		if (winner?.sourceKey === 'amll' && winner.payload?.yrc?.lyric) {
			runtimeState.stopStream();
			notifyExternalWordLyrics(songIdStr, 'AMLL TTML DB');
			const hasExistingT = Boolean((typeof rawLyrics?.tlyric === 'string' ? rawLyrics.tlyric : rawLyrics?.tlyric?.lyric)?.trim());
			const hasExistingR = Boolean((typeof rawLyrics?.romalrc === 'string' ? rawLyrics.romalrc : rawLyrics?.romalrc?.lyric)?.trim());
			const emitPayload = {
				yrc: winner.payload.yrc,
				...(winner.payload.lrc?.lyric ? { lrc: winner.payload.lrc } : {}),
				...(!hasExistingT && winner.payload.tlyric?.lyric ? { tlyric: winner.payload.tlyric } : {}),
				...(!hasExistingR && winner.payload.romalrc?.lyric ? { romalrc: winner.payload.romalrc } : {}),
				...(winner.payload.amllRaw ? { amllRaw: winner.payload.amllRaw } : {}),
				source: winner.payload.source || { name: 'AMLL TTML DB' },
			};
			showStatus('自动选择最佳歌词：AMLL TTML DB');
			emitUpdate(emitPayload);
			return emitPayload;
		}
		if ((winner?.sourceKey === 'kugou' || winner?.sourceKey === 'qq') && winner.payload?.yrc?.lyric) {
			runtimeState.stopStream();
			const srcName = winner.payload.source?.name || winner.sourceKey;
			if (songIdStr) notifyExternalWordLyrics(songIdStr, srcName);
			const hasExistingT = Boolean((typeof rawLyrics?.tlyric === 'string' ? rawLyrics.tlyric : rawLyrics?.tlyric?.lyric)?.trim());
			const hasExistingR = Boolean((typeof rawLyrics?.romalrc === 'string' ? rawLyrics.romalrc : rawLyrics?.romalrc?.lyric)?.trim());
			const emitPayload = {
				yrc: winner.payload.yrc,
				...(winner.payload.lrc?.lyric ? { lrc: winner.payload.lrc } : {}),
				...(!hasExistingT && winner.payload.tlyric?.lyric ? { tlyric: winner.payload.tlyric } : {}),
				...(!hasExistingR && winner.payload.romalrc?.lyric ? { romalrc: winner.payload.romalrc } : {}),
				source: winner.payload.source,
			};
			showStatus(`自动选择最佳歌词：${srcName}`);
			emitUpdate(emitPayload);
			return emitPayload;
		}
	} else {
		if (rawLyrics && !rawLyrics?.source?.apiIntercepted) {
			if ((hasOffYrc && officialRank >= 0 && officialRank < alignerRank)
				&& !prioOrder.slice(0, officialRank).some((k) => (
					(k === 'amll' && amllEnabled())
					|| ((k === 'kugou' || k === 'qq') && crossPlatformEnabled())
				))) {
				runtimeState.stopStream();
				return null;
			}
			if (isAmllSrc && prioOrder.indexOf('amll') >= 0 && prioOrder.indexOf('amll') < alignerRank) {
				runtimeState.stopStream();
				return null;
			}
		}
		const officialOverriddenByHigher = hasOffYrc && officialRank > 0
			&& prioOrder.slice(0, officialRank).some((k) => (
				(k === 'amll' && amllEnabled())
				|| ((k === 'kugou' || k === 'qq') && crossPlatformEnabled())
			));
		if (!officialOverriddenByHigher && alignerRank > 0 && Array.isArray(lines)
			&& lines.some((l) => Array.isArray(l?.dynamicLyric) && l.dynamicLyric.length > 1)) {
			runtimeState.stopStream();
			return null;
		}
	}
	if (!useAutoBest && !_fromIntercept && alignerRank > 0) {
		const preSources = prioOrder.slice(0, alignerRank);
		for (const src of preSources) {
			if (signal?.aborted) return null;
			if (src === 'official') {
				if (hasOffYrc) {
					runtimeState.stopStream();
					return null;
				}
			} else if (src === 'amll') {
				if (isAmllSrc) {
					runtimeState.stopStream();
					return null;
				}
				if (amllEnabled() && /^[1-9]\d*$/.test(songIdStr)) {
					const amllPayload = await fetchAmllTtmlLyrics(songIdStr, { signal });
					if (signal?.aborted) return null;
					if (amllPayload?.yrc?.lyric) {
						runtimeState.stopStream();
						notifyExternalWordLyrics(songIdStr, 'AMLL TTML DB');
						const hasExistingT = Boolean((typeof rawLyrics?.tlyric === 'string' ? rawLyrics.tlyric : rawLyrics?.tlyric?.lyric)?.trim());
						const hasExistingR = Boolean((typeof rawLyrics?.romalrc === 'string' ? rawLyrics.romalrc : rawLyrics?.romalrc?.lyric)?.trim());
						const emitPayload = {
							yrc: amllPayload.yrc,
							...(amllPayload.lrc?.lyric ? { lrc: amllPayload.lrc } : {}),
							...(!hasExistingT && amllPayload.tlyric?.lyric ? { tlyric: amllPayload.tlyric } : {}),
							...(!hasExistingR && amllPayload.romalrc?.lyric ? { romalrc: amllPayload.romalrc } : {}),
							...(amllPayload.amllRaw ? { amllRaw: amllPayload.amllRaw } : {}),
							source: amllPayload.source || { name: 'AMLL TTML DB' },
						};
						showStatus('已命中 AMLL TTML 逐字歌词');
						emitUpdate(emitPayload);
						return emitPayload;
					}
				}
			} else if ((src === 'kugou' || src === 'qq') && crossPlatformEnabled()) {
				const trackMeta = getTrackMetaForFallback(songIdStr, rawLyrics);
				if (trackMeta?.title) {
					const extPayload = src === 'kugou'
						? await fetchKugouKrcLyrics(trackMeta, { signal })
						: await fetchQqQrcLyrics(trackMeta, { signal });
					if (signal?.aborted) return null;
					if (extPayload?.yrc?.lyric) {
						runtimeState.stopStream();
						if (songIdStr) notifyExternalWordLyrics(songIdStr, extPayload.source?.name || src);
						const hasExistingT = Boolean((typeof rawLyrics?.tlyric === 'string' ? rawLyrics.tlyric : rawLyrics?.tlyric?.lyric)?.trim());
						const hasExistingR = Boolean((typeof rawLyrics?.romalrc === 'string' ? rawLyrics.romalrc : rawLyrics?.romalrc?.lyric)?.trim());
						const emitPayload = {
							yrc: extPayload.yrc,
							...(extPayload.lrc?.lyric ? { lrc: extPayload.lrc } : {}),
							...(!hasExistingT && extPayload.tlyric?.lyric ? { tlyric: extPayload.tlyric } : {}),
							...(!hasExistingR && extPayload.romalrc?.lyric ? { romalrc: extPayload.romalrc } : {}),
							source: extPayload.source,
						};
						showStatus(`已命中 ${extPayload.source?.name || src} 逐字歌词`);
						emitUpdate(emitPayload);
						return emitPayload;
					}
				}
			}
		}
	}
	if (songIdStr) skippedWordLyricSongs.delete(songIdStr);
	if (!_fromIntercept && songId != null) {
		runtimeState.lastBridgeSongId = String(songId);
	}
	const prevAudioPath = getUnencryptedLocalPath();
	const prevPlaying = getStore()?.getState?.()?.playing;
	const willStayOnline = !prevAudioPath && prevPlaying && prevPlaying.trackFileType !== 'local'
		&& /^[1-9]\d*$/.test(String(songId)) && onlineEnabled() && isEnabled();
	runtimeState.stopStream(willStayOnline);
	showStatus('等待可用音源');
	if (!isEnabled()) {
		console.debug('[LyricAligner] Alignment skipped: disabled');
		return null;
	}
	const audioPath = getUnencryptedLocalPath();
	const playing = getStore()?.getState?.()?.playing;
	const playingId = playing?.resourceTrackId || playing?.originFromTrack?.lrcid || playing?.originFromTrack?.track?.tid || playing?.curTrack?.id;
	const online = !audioPath && playing && (!playingId || String(playingId) === String(songId)) && playing.trackFileType !== 'local'
		&& /^[1-9]\d*$/.test(String(songId)) && onlineEnabled();
	if (!online && !AUDIO_EXT_PATTERN.test(audioPath)) return null;
	if (!Array.isArray(lines) || lines.length === 0) return null;

	const fingerprint = lines.map((l) => `${l?.time ?? 0}:${l?.originalLyric ?? ''}`).join('|');
	const enSylTag = enSyllablesEnabled() ? ':ensyl' : ':enword';
	const cacheKey = `${audioPath}::${fingerprint}${enSylTag}`;
	if (!online && songYrcCache.has(cacheKey)) {
		const cachedYrc = songYrcCache.get(cacheKey);
		songYrcCache.delete(cacheKey);
		songYrcCache.set(cacheKey, cachedYrc);
		const payload = { yrc: { lyric: cachedYrc }, source: { name: 'LyricAligner(模型)', externalAligner: true } };
		emitUpdate(payload);
		return payload;
	}

	const songLang = detectSongLanguage(lines);
	const order = orderLineIndicesForAlignment(lines.length, startLineIndex);
	const alignedByIndex = new Map();
	const reusedByIndex = new Map();
	const legacyByIndex = new Map();
	const predictedByIndex = new Map();
	const displayedByIndex = new Map();
	const deferredIndices = new Set();
	const legacyKeys = [];
	let getCurrentPlayMs = () => null;
	let newlyAlignedCount = 0;
	let lastEmitAt = 0;
	let lastEmittedYrc = '';

	const track = playing?.curPlaying?.track ?? playing?.curTrack;
	const trackMeta = track ?? playing?.curPlaying?.mainSong ?? playing?.curPlaying?.program;
	const localMeta = playing?.curPlaying?.localTrack;
	const songName = String(trackMeta?.name || localMeta?.title || localMeta?.name || '').trim();
	const artistArr = trackMeta?.artists ?? trackMeta?.ar ?? localMeta?.artists;
	const artist = Array.isArray(artistArr)
		? artistArr.map((a) => String(a?.name ?? a ?? '').trim()).filter(Boolean).join(' / ')
		: String(trackMeta?.artistName || localMeta?.artist || '').trim();
	const trackDurationMs = Math.round(Number(track?.duration || track?.dt || playing?.resourceDuration || 0));
	const jobs = [];
	for (const idx of order) {
		const line = lines[idx];
		const text = !line?.isInterlude && extractAlignableText(line?.originalLyric);
		if (!text) continue;
		const start = Math.max(0, Math.round(Number(line.time) || 0));
		if (isMetadataLyricLine(text, { idx, timeMs: start, songName, artist })) continue;
		const next = lines[idx + 1];
		const isLastLine = !(Number(line.duration) > 0) && !next;
		let raw;
		if (Number(line.duration) > 0) {
			raw = Number(line.duration);
		} else if (next) {
			raw = Number(next.time) - start;
		} else if (trackDurationMs > start + 1000) {
			raw = Math.min(15000, Math.max(MIN_LINE_LENGTH_MS, trackDurationMs - start - 500));
		} else {
			raw = Math.min(12000, Math.max(4000, text.length * 450));
		}
		if (!Number.isFinite(raw) || raw < MIN_LINE_LENGTH_MS) continue;
		const romanLyric = typeof line?.romanLyric === 'string' ? line.romanLyric.trim() : '';
		jobs.push({ idx, start, length: Math.min(MAX_LINE_LENGTH_MS, Math.round(raw)), text, lang: songLang, isLastLine, romanLyric });
	}
	const jobsByIndex = new Map(jobs.map((j) => [j.idx, j]));
	const songMsPerWeight = estimateSongTempo(jobs, songLang);
	const localTempos = estimateLocalTempos(jobs, songLang);

	const applyChorusTemplate = (srcJob, srcAligned) => {
		const normKey = normalizeLyricKey(srcJob.text);
		if (normKey.length < 2) return 0;
		let reused = 0;
		for (const other of jobs) {
			if (other.idx === srcJob.idx || alignedByIndex.has(other.idx)) continue;
			if (normalizeLyricKey(other.text) !== normKey) continue;
			const projected = projectChorusTemplate(srcJob, srcAligned, other);
			if (projected) {
				reusedByIndex.set(other.idx, projected);
				reused += 1;
			}
		}
		return reused;
	};

	const emitProgress = (force = false) => {
		if (signal?.aborted) return;
		const playMs = getCurrentPlayMs();
		for (const job of jobs) {
			const best = alignedByIndex.get(job.idx)
				?? reusedByIndex.get(job.idx)
				?? legacyByIndex.get(job.idx)
				?? predictedByIndex.get(job.idx);
			if (!best) continue;
			const existing = displayedByIndex.get(job.idx);
			if (existing === best) {
				deferredIndices.delete(job.idx);
				continue;
			}
			const isCurrentlySung = existing !== undefined && playMs !== null
				&& playMs >= job.start - 150 && playMs <= job.start + job.length + 150;
			if (isCurrentlySung) {
				deferredIndices.add(job.idx);
				continue;
			}
			displayedByIndex.set(job.idx, best);
			deferredIndices.delete(job.idx);
		}
		if (displayedByIndex.size === 0) return;
		const now = Date.now();
		if (
			!force
			&& displayedByIndex.size > 1
			&& newlyAlignedCount < EMIT_EVERY_N_LINES
			&& (now - lastEmitAt) < EMIT_INTERVAL_MS
		) {
			return;
		}
		const yrc = buildHubertFaYrc(lines, displayedByIndex);
		if (!yrc || yrc === lastEmittedYrc) return;
		lastEmittedYrc = yrc;
		lastEmitAt = now;
		newlyAlignedCount = 0;
		const hasReal = alignedByIndex.size > 0 || reusedByIndex.size > 0;
		const hasPredicted = jobs.some((j) =>
			!alignedByIndex.has(j.idx)
			&& !reusedByIndex.has(j.idx)
			&& !legacyByIndex.has(j.idx)
			&& predictedByIndex.has(j.idx));
		const source = hasReal
			? { name: hasPredicted ? 'LyricAligner(模型) / LyricAligner(音素)' : 'LyricAligner(模型)', externalAligner: true }
			: legacyByIndex.size > 0
				? { name: 'LyricAligner(模型 · 旧版缓存)', externalAligner: true, legacyCache: true }
				: { name: 'LyricAligner(音素)', externalAligner: true, predicted: true };
		emitUpdate({ yrc: { lyric: yrc }, source });
	};

	const flushDeferred = (playMs) => {
		if (!deferredIndices.size) return;
		let ready = false;
		for (const idx of deferredIndices) {
			const job = jobsByIndex.get(idx);
			if (!job || playMs < job.start - 150 || playMs > job.start + job.length + 150) {
				ready = true;
				break;
			}
		}
		if (ready) emitProgress(true);
	};
	if (!jobs.length) return null;
	const key = timingKey(songId, fingerprint + JSON.stringify(jobs.map(j => j.length)) + enSylTag);
	if (online) {
		const cache = loadTimings(key);
		for (const job of jobs) {
			const row = cache.get(job.idx);
			if (Array.isArray(row) && row.length) {
				alignedByIndex.set(job.idx, row);
				applyChorusTemplate(job, row);
			}
		}
		if (alignedByIndex.size < jobs.length) {
			const legacy = loadLegacyTimings(songId, key, jobsByIndex);
			for (const [idx, row] of legacy.map) {
				if (!alignedByIndex.has(idx)) legacyByIndex.set(idx, row);
			}
			legacyKeys.push(...legacy.keys);
		}
		if (alignedByIndex.size < jobs.length && predictEnabled()) {
			for (const job of jobs) {
				if (!alignedByIndex.has(job.idx) && !reusedByIndex.has(job.idx) && !legacyByIndex.has(job.idx)) {
					const predictLen = job.isLastLine
						? Math.min(job.length, Math.max(4000, Math.round(job.text.length * 450)))
						: job.length;
					const predicted = predictLineAlignment(job.text, job.start, predictLen, {
						lang: songLang,
						romanLyric: job.romanLyric,
						msPerWeight: localTempos.get(job.idx) ?? songMsPerWeight,
					});
					if (predicted.length) predictedByIndex.set(job.idx, predicted);
				}
			}
		}
		emitProgress(true);
		if (alignedByIndex.size === jobs.length) {
			showStatus('已从缓存载入 ' + jobs.length + ' 行');
			return null;
		}
	}

	const isLocalOnnxReady = () => localOnnxEnabled() && defaultNeriEngine.isReady();

	if (online) {
		jobs.sort((a, b) => a.start - b.start);
		const watcher = watchPlayback({
			songId,
			jobs,
			signal,
			aligned: alignedByIndex,
			onAdvance: flushDeferred,
			submit: async ({ idx, isLastLine: _isLastLine, romanLyric: _romanLyric, ...body }, samples, current) => {
				const tryEnvelopeCalibrate = () => {
					if (!current() || signal?.aborted) return;
					if (alignedByIndex.has(idx) || reusedByIndex.has(idx) || legacyByIndex.has(idx)) return;
					const baseSpans = predictedByIndex.get(idx);
					if (!baseSpans || !samples) return;
					const calibrated = calibrateLineWithAudioEnvelope(samples, body.start, body.length, baseSpans);
					if (calibrated && calibrated.length) {
						predictedByIndex.set(idx, calibrated);
						const srcJob = jobsByIndex.get(idx);
						const srcNormKey = srcJob ? normalizeLyricKey(srcJob.text) : '';
						if (srcNormKey.length >= 2) {
							for (const other of jobs) {
								if (other.idx === idx || alignedByIndex.has(other.idx) || reusedByIndex.has(other.idx) || legacyByIndex.has(other.idx)) continue;
								if (normalizeLyricKey(other.text) !== srcNormKey) continue;
								const projected = projectChorusTemplate(srcJob, calibrated, other);
								if (projected && projected.length) predictedByIndex.set(other.idx, projected);
							}
						}
						emitProgress(false);
					}
				};
				if (!isLocalOnnxReady()) {
					tryEnvelopeCalibrate();
					return;
				}
				let result = null;
				try {
					result = await defaultNeriEngine.alignLinePcm({
						pcm: samples,
						sampleRate: 48000,
						channels: 1,
						lineStartMs: body.start,
						lineLengthMs: body.length,
						text: body.text,
						lang: songLang,
					});
				} catch (_) {
					tryEnvelopeCalibrate();
					return;
				}
				if (!current() || signal?.aborted || !Array.isArray(result) || !result.length) {
					tryEnvelopeCalibrate();
					return;
				}
				const compact = result.map(({ start_char, end_char, start_ms, end_ms }) =>
					({ start_char, end_char, start_ms, end_ms }));
				alignedByIndex.set(idx, compact);
				const job = jobsByIndex.get(idx);
				const reusedCount = job ? applyChorusTemplate(job, compact) : 0;
				const lineTexts = {};
				for (const [lIdx, lJob] of jobsByIndex.entries()) {
					if (alignedByIndex.has(lIdx)) lineTexts[lIdx] = lJob.text;
				}
				saveTimings(key, alignedByIndex, legacyKeys, {
					songId: String(songId || ''),
					songName,
					artist,
					mode: 'online',
					lang: songLang,
					totalLines: jobs.length,
					lineTexts,
				});
				legacyKeys.length = 0;
				showStatus('端侧在线对齐完成 ' + alignedByIndex.size + ' / ' + jobs.length + ' 行');
				newlyAlignedCount += 1;
				emitProgress(reusedCount > 0 || alignedByIndex.size === jobs.length);
				if (alignedByIndex.size === jobs.length) runtimeState.stopStream();
			},
		});
		if (watcher?.getCurrentPlayMs) getCurrentPlayMs = watcher.getCurrentPlayMs;
		return null;
	}

	if (isLocalOnnxReady() && audioPath) {
		const localBaseName = String(audioPath).split(/[\\/]/).pop() || '本地歌曲';
		const localCacheId = songIdStr || ('local-' + localBaseName);
		const localKey = timingKey(localCacheId, audioPath + '::' + fingerprint + JSON.stringify(jobs.map((j) => j.length)) + enSylTag);
		const localCache = loadTimings(localKey);
		if (localCache.size > 0) {
			for (const job of jobs) {
				const row = localCache.get(job.idx);
				if (Array.isArray(row) && row.length) {
					alignedByIndex.set(job.idx, row);
					applyChorusTemplate(job, row);
				}
			}
			if (alignedByIndex.size > 0) {
				const finalYrc = buildHubertFaYrc(lines, alignedByIndex);
				if (finalYrc) {
					setSongYrcCache(cacheKey, finalYrc);
					const payload = { yrc: { lyric: finalYrc }, source: { name: 'LyricAligner(端侧)', externalAligner: true } };
					if (finalYrc !== lastEmittedYrc) {
						emitUpdate(payload);
					}
					showStatus('已从缓存载入 ' + alignedByIndex.size + ' 行');
					return payload;
				}
			}
		}
		try {
			let rawBytes = null;
			if (typeof betterncm !== 'undefined' && typeof betterncm?.fs?.readFileBinary === 'function') {
				rawBytes = await betterncm.fs.readFileBinary(audioPath);
			} else if (typeof fetch === 'function') {
				const fileUrl = 'file:///' + String(audioPath).replace(/\\/g, '/').replace(/^\/+/, '');
				const resp = await fetch(fileUrl, signal ? { signal } : undefined);
				if (resp?.ok) rawBytes = await resp.arrayBuffer();
			}
			if (signal?.aborted) return null;
			if (rawBytes) {
				const pcm16k = await decodeAudioTo16kMono(rawBytes);
				if (signal?.aborted) return null;
				const localLines = jobs.map((j) => ({
					time: j.start,
					duration: j.length,
					originalLyric: j.text,
				}));
				const results = await defaultNeriEngine.alignFullAudio({
					pcm16k,
					lines: localLines,
					lang: songLang,
				});
				if (signal?.aborted) return null;
				for (let jIdx = 0; jIdx < jobs.length; jIdx += 1) {
					const spans = results.get(jIdx);
					if (!Array.isArray(spans) || !spans.length) continue;
					const job = jobs[jIdx];
					alignedByIndex.set(job.idx, spans);
					applyChorusTemplate(job, spans);
					newlyAlignedCount += 1;
				}
				if (alignedByIndex.size > 0) {
					const lineTexts = {};
					for (const [lIdx, lJob] of jobsByIndex.entries()) {
						if (alignedByIndex.has(lIdx)) lineTexts[lIdx] = lJob.text;
					}
					saveTimings(localKey, alignedByIndex, [], {
						songId: String(songId || localCacheId),
						songName: songName || localBaseName,
						artist,
						mode: 'local',
						lang: songLang,
						totalLines: jobs.length,
						lineTexts,
					});
					const finalYrc = buildHubertFaYrc(lines, alignedByIndex);
					if (finalYrc) {
						setSongYrcCache(cacheKey, finalYrc);
						const payload = { yrc: { lyric: finalYrc }, source: { name: 'LyricAligner(端侧)', externalAligner: true } };
						if (finalYrc !== lastEmittedYrc) {
							emitUpdate(payload);
						}
						showStatus('端侧本地对齐完成 ' + alignedByIndex.size + ' / ' + jobs.length + ' 行');
						return payload;
					}
				}
			}
		} catch (err) {
			console.debug('[LyricAligner] Local ONNX full-audio align failed:', err);
		}
	}

	return null;
};

module.exports = {
	skippedWordLyricSongs,
	notifyExternalWordLyrics,
	alignLyrics,
};
