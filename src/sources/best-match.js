'use strict';

const {
	isEnabled,
	amllEnabled,
	crossPlatformEnabled,
	autoBestLyricsEnabled,
	localOnnxEnabled,
	getBestMatchPriority,
	getPriorityOrder,
} = require('../config');
const { defaultNeriEngine } = require('../neri/engine');
const {
	AMLL_TTML_MIRRORS,
	AMLL_TIMEOUT_MS,
	fetchAmllTtmlLyrics,
} = require('./amll');
const {
	EXTERNAL_PLATFORM_TIMEOUT_MS,
	getTrackMetaForFallback,
	fetchWithTimeout,
} = require('./external-common');
const { fetchKugouKrcLyrics } = require('./kugou');
const { fetchQqQrcLyrics } = require('./qq');

const scoreWordLyricCandidate = (sourceKey, payload, { matchScore } = {}) => {
	const yrcText = typeof payload?.yrc === 'string' ? payload.yrc : (payload?.yrc?.lyric || '');
	const yrcLines = String(yrcText ?? '').split(/\r?\n/);
	let yrcLineCount = 0;
	for (const ln of yrcLines) {
		if (/^\[\d+,\d+\]\(\d+,\d+,\d+\)/.test(ln.trim())) yrcLineCount += 1;
	}
	if (yrcLineCount === 0) {
		return { valid: false, total: 0, highConfidence: false, yrcLineCount: 0, confidence: 0 };
	}
	const rawConf = matchScore !== undefined ? matchScore : (payload?.matchScore !== undefined ? payload.matchScore : 100);
	const confidence = Math.max(0, Math.min(100, Number(rawConf) || 0));
	const highConfidence = confidence >= 85 && yrcLineCount >= 3;
	let bonus = 0;
	const hasTrans = Boolean(
		(typeof payload?.tlyric === 'string' ? payload.tlyric : payload?.tlyric?.lyric)?.trim()
		|| (typeof payload?.ytlrc === 'string' ? payload.ytlrc : payload?.ytlrc?.lyric)?.trim()
		|| payload?.amllRaw?.tlyric?.lyric?.trim()
		|| (payload?.amllRaw?.tlyricByLang && Object.keys(payload.amllRaw.tlyricByLang).length > 0)
	);
	if (hasTrans) bonus += 6;
	const hasRoma = Boolean(
		(typeof payload?.romalrc === 'string' ? payload.romalrc : payload?.romalrc?.lyric)?.trim()
		|| (typeof payload?.yromalrc === 'string' ? payload.yromalrc : payload?.yromalrc?.lyric)?.trim()
		|| payload?.amllRaw?.romalrc?.lyric?.trim()
	);
	if (hasRoma) bonus += 3;
	const hasDuet = Boolean(
		(Array.isArray(payload?.amllRaw?.duetEntries) && payload.amllRaw.duetEntries.length > 0)
		|| (Array.isArray(payload?.duetEntries) && payload.duetEntries.length > 0)
	);
	if (hasDuet) bonus += 4;
	const penalty = yrcLineCount < 3 ? 20 : 0;
	return {
		valid: true,
		total: confidence + bonus - penalty,
		highConfidence,
		yrcLineCount,
		confidence,
	};
};

const selectBestWordLyricCandidate = (candidates, { preferredSource = getBestMatchPriority(), priorityOrder = getPriorityOrder() } = {}) => {
	const list = Array.isArray(candidates) ? candidates : [];
	const scored = [];
	for (const item of list) {
		if (!item || !item.payload) continue;
		const score = scoreWordLyricCandidate(item.sourceKey, item.payload, { matchScore: item.matchScore });
		if (score.valid) {
			scored.push({ ...item, score });
		}
	}
	if (scored.length === 0) return null;
	const highConf = scored.filter((c) => c.score.highConfidence);
	if (highConf.length >= 2) {
		const preferred = highConf.find((c) => c.sourceKey === preferredSource);
		if (preferred) return preferred;
	}
	const pool = highConf.length > 0 ? highConf : scored;
	const rankOf = (key) => {
		const idx = priorityOrder.indexOf(key);
		return idx >= 0 ? idx : 999;
	};
	pool.sort((a, b) => {
		if (b.score.total !== a.score.total) return b.score.total - a.score.total;
		const aPref = a.sourceKey === preferredSource ? -1 : 0;
		const bPref = b.sourceKey === preferredSource ? -1 : 0;
		if (aPref !== bPref) return aPref - bPref;
		return rankOf(a.sourceKey) - rankOf(b.sourceKey);
	});
	return pool[0];
};

const resolveBestWordLyric = async ({ songId, rawLyrics, hasOfficialYrc, fetchImpl, signal, timeoutMs = 0 } = {}) => {
	if (signal?.aborted) return null;
	const id = String(songId ?? '').trim();
	const preferredSource = getBestMatchPriority();
	const jobs = [];
	if (hasOfficialYrc && rawLyrics) {
		const officialCandidate = { sourceKey: 'official', payload: rawLyrics, matchScore: 100 };
		if (preferredSource === 'official') {
			const sc = scoreWordLyricCandidate('official', rawLyrics, { matchScore: 100 });
			if (sc.valid && sc.highConfidence) {
				return { ...officialCandidate, score: sc };
			}
		}
		jobs.push(Promise.resolve(officialCandidate));
	}
	const raceController = typeof AbortController === 'function' ? new AbortController() : null;
	let raceTimer = null;
	let onAbortFinish = null;
	const onParentAbort = () => {
		raceController?.abort();
		if (onAbortFinish) onAbortFinish();
	};
	if (signal && raceController) {
		signal.addEventListener?.('abort', onParentAbort, { once: true });
	}
	const raceSignal = raceController?.signal || signal;
	const cleanup = () => {
		if (raceTimer !== null && typeof clearTimeout === 'function') {
			clearTimeout(raceTimer);
			raceTimer = null;
		}
		if (signal && raceController) {
			signal.removeEventListener?.('abort', onParentAbort);
		}
	};
	if (amllEnabled() && /^[1-9]\d*$/.test(id)) {
		jobs.push(
			fetchAmllTtmlLyrics(id, { signal: raceSignal, fetchImpl })
				.then((payload) => (payload?.yrc?.lyric ? { sourceKey: 'amll', payload, matchScore: 100 } : null))
				.catch(() => null)
		);
	}
	if (crossPlatformEnabled()) {
		const meta = getTrackMetaForFallback(id, rawLyrics);
		if (meta?.title) {
			jobs.push(
				fetchKugouKrcLyrics(meta, { signal: raceSignal, fetchImpl })
					.then((payload) => (payload?.yrc?.lyric ? { sourceKey: 'kugou', payload, matchScore: payload.matchScore } : null))
					.catch(() => null)
			);
			jobs.push(
				fetchQqQrcLyrics(meta, { signal: raceSignal, fetchImpl })
					.then((payload) => (payload?.yrc?.lyric ? { sourceKey: 'qq', payload, matchScore: payload.matchScore } : null))
					.catch(() => null)
			);
		}
	}
	if (jobs.length === 0) {
		cleanup();
		return null;
	}
	return new Promise((resolve) => {
		const results = [];
		let remaining = jobs.length;
		let settled = false;
		const finish = (winner) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(winner);
		};
		onAbortFinish = () => finish(null);
		if (timeoutMs > 0 && typeof setTimeout === 'function') {
			raceTimer = setTimeout(() => {
				raceController?.abort();
				finish(selectBestWordLyricCandidate(results, { preferredSource }));
			}, timeoutMs);
		}
		if (signal?.aborted) {
			finish(null);
			return;
		}
		for (const job of jobs) {
			job.then((item) => {
				if (!settled && item) {
					results.push(item);
					if (item.sourceKey === preferredSource) {
						const sc = scoreWordLyricCandidate(item.sourceKey, item.payload, { matchScore: item.matchScore });
						if (sc.valid && sc.highConfidence) {
							raceController?.abort();
							finish({ ...item, score: sc });
							return;
						}
					}
				}
				remaining -= 1;
				if (remaining === 0 && !settled) {
					finish(selectBestWordLyricCandidate(results, { preferredSource }));
				}
			}).catch(() => {
				remaining -= 1;
				if (remaining === 0 && !settled) {
					finish(selectBestWordLyricCandidate(results, { preferredSource }));
				}
			});
		}
	});
};

const baseFetch = (typeof window !== 'undefined' && typeof window.fetch === 'function')
	? window.fetch.bind(window)
	: (typeof fetch === 'function' ? fetch : null);
const SOURCE_PROBE_TIMEOUT_MS = 4000;

const safeUrlHost = (url) => {
	try {
		return new URL(url).host || url;
	} catch (_) {
		const m = String(url ?? '').match(/^https?:\/\/([^/]+)/i);
		return m ? m[1] : String(url ?? '');
	}
};

const checkLyricSourceAvailability = async (sourceKey, { fetchImpl, signal, timeoutMs = SOURCE_PROBE_TIMEOUT_MS } = {}) => {
	const key = String(sourceKey ?? '').trim();
	const fn = fetchImpl || baseFetch || (typeof fetch === 'function' ? fetch : null);

	if (key === 'official') {
		return {
			source: 'official',
			status: 'ok',
			label: '内置可用',
			detail: '网易云客户端内置歌词接口',
		};
	}

	if (key === 'amll') {
		if (!amllEnabled()) {
			return { source: 'amll', status: 'disabled', label: '已关闭' };
		}
		if (!fn) {
			return { source: 'amll', status: 'off', label: '不可用', detail: '当前环境无可用 fetch' };
		}
		let lastErr = '';
		for (const tpl of AMLL_TTML_MIRRORS) {
			const url = tpl.replace('{id}', '186016');
			const t0 = Date.now();
			try {
				let res = await fetchWithTimeout(fn, url, { method: 'HEAD', cache: 'no-store' }, signal, timeoutMs);
				if (res?.status === 405) {
					res = await fetchWithTimeout(fn, url, { method: 'GET', cache: 'no-store' }, signal, timeoutMs);
				}
				const latencyMs = Math.max(0, Date.now() - t0);
				if (res && (res.ok || res.status === 404)) {
					return {
						source: 'amll',
						status: 'ok',
						label: `可用 · ${latencyMs}ms`,
						latencyMs,
						detail: safeUrlHost(url),
					};
				}
				lastErr = `HTTP ${res?.status ?? 'error'}`;
			} catch (err) {
				if (signal?.aborted) {
					return { source: 'amll', status: 'off', label: '已取消' };
				}
				lastErr = err?.name === 'AbortError' ? '连接超时' : (err?.message || '镜像连接失败');
			}
		}
		return {
			source: 'amll',
			status: 'off',
			label: '不可用',
			detail: lastErr || '镜像连接失败',
		};
	}

	if (key === 'kugou') {
		if (!crossPlatformEnabled()) {
			return { source: 'kugou', status: 'disabled', label: '已关闭' };
		}
		if (!fn) {
			return { source: 'kugou', status: 'off', label: '不可用', detail: '当前环境无可用 fetch' };
		}
		const t0 = Date.now();
		try {
			const url = 'https://lyrics.kugou.com/search?ver=1&man=yes&client=pc&keyword=%E6%99%B4%E5%A4%A9';
			const res = await fetchWithTimeout(fn, url, { method: 'GET', cache: 'no-store' }, signal, timeoutMs);
			const latencyMs = Math.max(0, Date.now() - t0);
			if (!res?.ok) {
				return { source: 'kugou', status: 'off', label: '不可用', detail: `HTTP ${res?.status ?? 'error'}` };
			}
			const json = await res.json();
			if (Array.isArray(json?.candidates)) {
				return {
					source: 'kugou',
					status: 'ok',
					label: `可用 · ${latencyMs}ms`,
					latencyMs,
					detail: `酷狗搜索正常（${json.candidates.length} 条候选）`,
				};
			}
			return { source: 'kugou', status: 'off', label: '不可用', detail: '响应格式异常' };
		} catch (err) {
			const reason = err?.name === 'AbortError' ? '连接超时' : (err?.message || '请求失败');
			return { source: 'kugou', status: 'off', label: '不可用', detail: reason };
		}
	}

	if (key === 'qq') {
		if (!crossPlatformEnabled()) {
			return { source: 'qq', status: 'disabled', label: '已关闭' };
		}
		if (!fn) {
			return { source: 'qq', status: 'off', label: '不可用', detail: '当前环境无可用 fetch' };
		}
		const t0 = Date.now();
		try {
			const body = {
				comm: { ct: '19', cv: '1859', uin: '0' },
				req: {
					method: 'DoSearchForQQMusicDesktop',
					module: 'music.search.SearchCgiService',
					param: { grp: 1, num_per_page: 1, page_num: 1, query: '晴天', search_type: 0 },
				},
			};
			const res = await fetchWithTimeout(
				fn,
				'https://u.y.qq.com/cgi-bin/musicu.fcg',
				{
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(body),
					cache: 'no-store',
				},
				signal,
				timeoutMs,
			);
			const latencyMs = Math.max(0, Date.now() - t0);
			if (!res?.ok) {
				return { source: 'qq', status: 'off', label: '不可用', detail: `HTTP ${res?.status ?? 'error'}` };
			}
			const json = await res.json();
			const list = json?.req?.data?.body?.song?.list;
			if (json?.code === 0 || Array.isArray(list)) {
				const count = Array.isArray(list) ? list.length : 0;
				return {
					source: 'qq',
					status: 'ok',
					label: `可用 · ${latencyMs}ms`,
					latencyMs,
					detail: `QQ 音乐搜索正常（${count} 条候选）`,
				};
			}
			return { source: 'qq', status: 'off', label: '不可用', detail: '响应格式异常' };
		} catch (err) {
			const reason = err?.name === 'AbortError' ? '连接超时' : (err?.message || '请求失败');
			return { source: 'qq', status: 'off', label: '不可用', detail: reason };
		}
	}

	if (key === 'aligner') {
		if (!isEnabled()) {
			return { source: 'aligner', status: 'disabled', label: '已关闭' };
		}
		if (localOnnxEnabled() && defaultNeriEngine.isReady()) {
			return {
				source: 'aligner',
				status: 'ok',
				label: '模型已就绪',
				detail: '已加载本地对齐模型，可自动逐字对齐',
			};
		}
		return {
			source: 'aligner',
			status: 'warn',
			label: '仅节奏估算',
			detail: '尚未加载对齐模型，暂使用歌词节奏估算',
		};
	}

	return { source: key, status: 'off', label: '未知来源' };
};

const checkAllLyricSourcesAvailability = async (options = {}) => {
	const order = getPriorityOrder();
	const entries = await Promise.all(
		order.map(async (key) => [key, await checkLyricSourceAvailability(key, options)])
	);
	return Object.fromEntries(entries);
};

module.exports = {
	scoreWordLyricCandidate,
	selectBestWordLyricCandidate,
	resolveBestWordLyric,
	checkLyricSourceAvailability,
	checkAllLyricSourcesAvailability,
};
