'use strict';

const STORAGE_PREFIX = 'hubertfa-lyrics-';
const MODEL_COMMIT_SHA = 'f59edd8589c2c285208101f8d376ac7b3ec2b654';
const ASSET_SHA256 = Object.freeze({
	int8: '45ed7a6b759defb6a9ade3f361ea6abd82b4aa1c283aee58aa46890163d0b04d',
	fp32: '2c60dd79c93581600b33bbc6684d9ca32e87824773bf1dcdc160b670fc523663',
	pron: '4dc5fb94d7d2d56cf6fe17abac1a05d048e936a04ee8e3ca57706a7baae10c56',
});
const GITHUB_CHINA_MIRRORS = [
	'https://gh-proxy.org/',
	'https://gh-proxy.com/',
	'https://hk.gh-proxy.com/',
	'https://ghproxy.net/',
];
const buildMirrorDownloadUrls = (rawUrl) => {
	const url = String(rawUrl ?? '').trim();
	if (!url) return [];
	const rawMatch = url.match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/i);
	if (rawMatch) {
		const [, owner, repo, branch, filePath] = rawMatch;
		const jsdmirrorUrl = `https://cdn.jsdmirror.com/gh/${owner}/${repo}@${branch}/${filePath}`;
		const fastlyUrl = `https://fastly.jsdelivr.net/gh/${owner}/${repo}@${branch}/${filePath}`;
		return [jsdmirrorUrl, fastlyUrl, ...GITHUB_CHINA_MIRRORS.map((prefix) => prefix + url), url];
	}
	if (/^https:\/\/(?:github\.com|raw\.githubusercontent\.com)\//i.test(url)) {
		return [...GITHUB_CHINA_MIRRORS.map((prefix) => prefix + url), url];
	}
	if (/^https:\/\/huggingface\.co\//i.test(url)) {
		return [url.replace(/^https:\/\/huggingface\.co\//i, 'https://hf-mirror.com/'), url];
	}
	return [url];
};
const DEFAULT_ONNX_MODEL_URLS = Object.freeze({
	int8: `https://raw.githubusercontent.com/SUlTlUS/LyricAligner/${MODEL_COMMIT_SHA}/models/nla-t-v3-int8.onnx`,
	fp32: `https://raw.githubusercontent.com/SUlTlUS/LyricAligner/${MODEL_COMMIT_SHA}/models/nla-t-v3-fp32.onnx`,
});
const DEFAULT_ONNX_PRON_URL = 'https://github.com/cwuom/NeriPlayer/releases/download/lyric-alignment-v3/nla-pron-v3.bin';
const AUDIO_EXT_PATTERN = /\.(?:flac|mp3|wav|m4a|aac|ogg|opus|wma)$/i;
const CJK_CHAR_PATTERN = /[\u3400-\u9fff]/g;
const MAX_SONG_YRC_CACHE = 32;
const DEFAULT_TIMING_CACHE_LIMIT = 500;
const MIN_TIMING_CACHE_LIMIT = 50;
const MAX_TIMING_CACHE_LIMIT = 10000;
const TIMING_CACHE_LIMIT_OPTIONS = Object.freeze([200, 500, 1000, 2000, 5000]);
const MIN_LINE_LENGTH_MS = 300;
const MAX_LINE_LENGTH_MS = 35000;
const EMIT_EVERY_N_LINES = 4;
const EMIT_INTERVAL_MS = 1200;

const readSetting = (key, fallback) => {
	try {
		const raw = localStorage.getItem(STORAGE_PREFIX + key);
		if (raw === null || raw === '') return fallback;
		return raw;
	} catch (_) {
		return fallback;
	}
};

const writeSetting = (key, value) => {
	try {
		localStorage.setItem(STORAGE_PREFIX + key, String(value));
	} catch (_) {
		// ignore storage quota errors
	}
};

const isEnabled = () => readSetting('enabled', 'true') !== 'false';

const getStore = () => {
	const root = document.getElementById('root')?._reactRootContainer?._internalRoot?.current;
	const queue = root ? [root] : [];
	for (let i = 0; queue.length && i < 150; i += 1) {
		const fiber = queue.shift();
		const store = fiber?.memoizedProps?.store;
		if (store?.getState && store?.subscribe) {
			return store;
		}
		if (fiber?.child) queue.push(fiber.child);
		if (fiber?.sibling) queue.push(fiber.sibling);
	}
	return null;
};

const getUnencryptedLocalPath = () => {
	const playing = getStore()?.getState?.()?.playing;
	const local = playing?.curPlaying?.localTrack;
	if (playing?.trackFileType === 'local' && local?.filename && !local.encryptFile) {
		return String(local.filename).trim();
	}
	return '';
};

const songYrcCache = new Map();
// Shared mutable runtime state across modules (never destructure primitives from this object).
const runtimeState = {
	stopStream: () => {},
	statusLabel: undefined,
	status: '等待缺少逐字时间的歌曲',
	lastBridgeSongId: '',
	activeInterceptSongId: '',
	activeInterceptAbort: null,
	onPriorityChange: null,
};

const setSongYrcCache = (key, yrc) => {
	if (!key || !yrc) return;
	if (songYrcCache.has(key)) {
		songYrcCache.delete(key);
	}
	songYrcCache.set(key, yrc);
	while (songYrcCache.size > MAX_SONG_YRC_CACHE) {
		const oldestKey = songYrcCache.keys().next().value;
		if (!oldestKey) break;
		songYrcCache.delete(oldestKey);
	}
};

const PLUGIN_VERSION = '1.0.2';
const API_VERSION = 1;
const TIMING_CACHE_VERSION = 'v5';
const timingPrefix = STORAGE_PREFIX + 'timing-' + TIMING_CACHE_VERSION + '-';

const showStatus = message => {
	runtimeState.status = message;
	if (runtimeState.statusLabel) runtimeState.statusLabel.textContent = message;
};
const onlineEnabled = () => true;
const predictEnabled = () => true;
const interceptApiEnabled = () => readSetting('intercept-api', 'false') === 'true';
const amllEnabled = () => readSetting('amll-enabled', 'true') !== 'false';
const crossPlatformEnabled = () => readSetting('cross-platform-enabled', 'true') !== 'false';
const autoBestLyricsEnabled = () => readSetting('auto-best-lyrics', 'true') !== 'false';
const enSyllablesEnabled = () => true;
const localOnnxEnabled = () => readSetting('local-onnx-enabled', 'true') !== 'false';
const cacheAlignEnabled = () => readSetting('cache-align-enabled', 'true') !== 'false';
const getTimingCacheLimit = () => {
	const n = Math.floor(Number(readSetting('cache-limit', String(DEFAULT_TIMING_CACHE_LIMIT))));
	if (!Number.isFinite(n)) return DEFAULT_TIMING_CACHE_LIMIT;
	return Math.max(MIN_TIMING_CACHE_LIMIT, Math.min(MAX_TIMING_CACHE_LIMIT, n));
};
const getOnnxModelVariant = () => (
	String(readSetting('onnx-model-variant', 'int8') || '').trim().toLowerCase() === 'fp32' ? 'fp32' : 'int8'
);
const getDefaultOnnxModelUrl = (variant = getOnnxModelVariant()) => (
	DEFAULT_ONNX_MODEL_URLS[variant === 'fp32' ? 'fp32' : 'int8']
);
const getOnnxModelUrl = () => String(readSetting('onnx-model-url', '') || '').trim() || getDefaultOnnxModelUrl();
const getOnnxPronUrl = () => String(readSetting('onnx-pron-url', DEFAULT_ONNX_PRON_URL) || '').trim() || DEFAULT_ONNX_PRON_URL;
const LA_EVENTS = Object.freeze({
	READY: 'lyricaligner:ready',
	CONFIG_CHANGED: 'lyricaligner:config-changed',
	CACHE_CLEARED: 'lyricaligner:cache-cleared',
	LYRICS_UPDATED: 'lyricaligner:lyrics-updated',
});
const getPublicConfig = () => ({
	enabled: isEnabled(),
	interceptApi: interceptApiEnabled(),
	autoBestLyrics: autoBestLyricsEnabled(),
	enSyllables: enSyllablesEnabled(),
	bestMatchPriority: getBestMatchPriority(),
	priorityOrder: getPriorityOrder(),
	amllEnabled: amllEnabled(),
	crossPlatformEnabled: crossPlatformEnabled(),
	localOnnxEnabled: localOnnxEnabled(),
	cacheAlignEnabled: cacheAlignEnabled(),
	localOnnxVariant: getOnnxModelVariant(),
	timingCacheLimit: getTimingCacheLimit(),
});
const emitLyricAlignerEvent = (name, detail = {}) => {
	const payload = {
		version: PLUGIN_VERSION,
		apiVersion: API_VERSION,
		timestamp: Date.now(),
		...detail,
	};
	const makeEvent = () => {
		if (typeof CustomEvent === 'function') {
			return new CustomEvent(name, { detail: payload, bubbles: true });
		}
		const ev = new Event(name);
		try { ev.detail = payload; } catch (_) {}
		return ev;
	};
	try {
		if (typeof document !== 'undefined' && typeof document.dispatchEvent === 'function') {
			document.dispatchEvent(makeEvent());
		} else if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
			window.dispatchEvent(makeEvent());
		}
	} catch (_) {}
};
const BEST_MATCH_SOURCES = ['official', 'amll', 'qq', 'kugou'];
const BEST_MATCH_LABELS = {
	official: '网易云音乐',
	amll: 'AMLLDB',
	qq: 'QQ 音乐',
	kugou: '酷狗音乐',
};
const getBestMatchPriority = () => {
	const v = String(readSetting('best-match-priority', 'amll') || '').trim();
	return BEST_MATCH_SOURCES.includes(v) ? v : 'amll';
};
const setBestMatchPriority = (val) => {
	const next = BEST_MATCH_SOURCES.includes(val) ? val : 'amll';
	writeSetting('best-match-priority', next);
	runtimeState.onPriorityChange?.();
	emitLyricAlignerEvent(LA_EVENTS.CONFIG_CHANGED, {
		key: 'bestMatchPriority',
		value: next,
		shouldReloadLyrics: true,
		config: getPublicConfig(),
	});
	document.dispatchEvent(new Event('rnp-lyric-format-changed'));
};
const DEFAULT_PRIORITY_ORDER = ['official', 'amll', 'kugou', 'qq', 'aligner'];
const PRIORITY_LABELS = {
	official: '网易云音乐',
	amll: 'AMLLDB',
	qq: 'QQ 音乐',
	kugou: '酷狗音乐',
	aligner: 'LyricAligner',
};
const normalizePriorityOrder = (raw) => {
	const list = Array.isArray(raw)
		? raw
		: String(raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
	const out = [];
	for (const item of list) {
		const key = String(item ?? '').trim();
		if (DEFAULT_PRIORITY_ORDER.includes(key) && !out.includes(key)) out.push(key);
	}
	for (const fallback of DEFAULT_PRIORITY_ORDER) {
		if (!out.includes(fallback)) out.push(fallback);
	}
	return out;
};
const getPriorityOrder = () => normalizePriorityOrder(
	readSetting('priority-order', DEFAULT_PRIORITY_ORDER.join(','))
);
const setPriorityOrder = (nextOrder) => {
	const normalized = normalizePriorityOrder(nextOrder);
	writeSetting('priority-order', normalized.join(','));
	runtimeState.onPriorityChange?.();
	emitLyricAlignerEvent(LA_EVENTS.CONFIG_CHANGED, {
		key: 'priorityOrder',
		value: normalized,
		shouldReloadLyrics: true,
		config: getPublicConfig(),
	});
	document.dispatchEvent(new Event('rnp-lyric-format-changed'));
	return normalized;
};

const openExternalUrl = (url) => {
	if (typeof betterncm !== 'undefined' && typeof betterncm?.ncm?.openUrl === 'function') {
		betterncm.ncm.openUrl(url);
	} else if (typeof betterncm !== 'undefined' && typeof betterncm?.app?.exec === 'function') {
		betterncm.app.exec(url);
	} else {
		window.open?.(url, '_blank');
	}
};

module.exports = {
	STORAGE_PREFIX,
	MODEL_COMMIT_SHA,
	ASSET_SHA256,
	GITHUB_CHINA_MIRRORS,
	buildMirrorDownloadUrls,
	DEFAULT_ONNX_MODEL_URLS,
	DEFAULT_ONNX_PRON_URL,
	AUDIO_EXT_PATTERN,
	CJK_CHAR_PATTERN,
	MAX_SONG_YRC_CACHE,
	DEFAULT_TIMING_CACHE_LIMIT,
	MIN_TIMING_CACHE_LIMIT,
	MAX_TIMING_CACHE_LIMIT,
	TIMING_CACHE_LIMIT_OPTIONS,
	MIN_LINE_LENGTH_MS,
	MAX_LINE_LENGTH_MS,
	EMIT_EVERY_N_LINES,
	EMIT_INTERVAL_MS,
	PLUGIN_VERSION,
	API_VERSION,
	TIMING_CACHE_VERSION,
	timingPrefix,
	LA_EVENTS,
	BEST_MATCH_SOURCES,
	BEST_MATCH_LABELS,
	DEFAULT_PRIORITY_ORDER,
	PRIORITY_LABELS,
	runtimeState,
	readSetting,
	writeSetting,
	isEnabled,
	getStore,
	getUnencryptedLocalPath,
	songYrcCache,
	setSongYrcCache,
	showStatus,
	onlineEnabled,
	predictEnabled,
	interceptApiEnabled,
	amllEnabled,
	crossPlatformEnabled,
	autoBestLyricsEnabled,
	enSyllablesEnabled,
	localOnnxEnabled,
	cacheAlignEnabled,
	getTimingCacheLimit,
	getOnnxModelVariant,
	getDefaultOnnxModelUrl,
	getOnnxModelUrl,
	getOnnxPronUrl,
	getPublicConfig,
	emitLyricAlignerEvent,
	getBestMatchPriority,
	setBestMatchPriority,
	normalizePriorityOrder,
	getPriorityOrder,
	setPriorityOrder,
	openExternalUrl,
};
