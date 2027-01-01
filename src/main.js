'use strict';

const {
	STORAGE_PREFIX,
	PLUGIN_VERSION,
	API_VERSION,
	LA_EVENTS,
	runtimeState,
	songYrcCache,
	showStatus,
	autoBestLyricsEnabled,
	localOnnxEnabled,
	buildMirrorDownloadUrls,
	getPublicConfig,
	emitLyricAlignerEvent,
	getBestMatchPriority,
	setBestMatchPriority,
	getPriorityOrder,
	setPriorityOrder,
} = require('./config');
const { splitEnglishWordToSyllables } = require('./phoneme-tables');
const {
	isMetadataLyricLine,
	isRapLine,
	detectSongLanguage,
} = require('./lyric-utils');
const {
	predictLineAlignment,
	estimateLocalTempos,
	calibrateLineWithAudioEnvelope,
} = require('./phoneme-predict');
const {
	getCacheStats,
	listCachedSongs,
	deleteCachedSong,
	clearLegacyCache,
	clearCacheByCategory,
	clearAllTimingStorage,
	trimTimingCacheToLimit,
	waitForTimingCacheReady,
} = require('./cache');
const {
	amllTtmlCache,
	parseTtmlToYrcPayload,
	fetchAmllTtmlLyrics,
} = require('./sources/amll');
const {
	externalPlatformCache,
	bytesToHex,
	scoreExternalTrackCandidate,
} = require('./sources/external-common');
const {
	decryptKrcBytes,
	parseKrcToYrcPayload,
	fetchKugouKrcLyrics,
} = require('./sources/kugou');
const {
	decryptQrcHex,
	parseQrcToYrcPayload,
	des3QrcTransform,
	fetchQqQrcLyrics,
} = require('./sources/qq');
const {
	scoreWordLyricCandidate,
	selectBestWordLyricCandidate,
	resolveBestWordLyric,
	checkLyricSourceAvailability,
	checkAllLyricSourcesAvailability,
} = require('./sources/best-match');
const {
	skippedWordLyricSongs,
	notifyExternalWordLyrics,
	alignLyrics,
} = require('./aligner');
const {
	injectYrcIntoApiResponse,
	installApiInterceptors,
	resetInterceptState,
} = require('./api-intercept');
const { showWelcomeModal } = require('./ui/welcome');
const { registerSettingsPanel } = require('./ui/settings');
const { resampleTo16kMono, computeLogMelWindow } = require('./neri/mel');
const { parsePronBin } = require('./neri/pron');
const { ctcForceAlign } = require('./neri/ctc-align');
const { createNeriEngine, defaultNeriEngine } = require('./neri/engine');
const {
	getLocalOnnxStatus,
	subscribeLocalOnnxStatus,
	refreshLocalOnnxCacheStatus,
	sha256Hex,
	importLocalOnnxAsset,
	initLocalOnnxEngine,
	clearLocalOnnxCache,
	decodeAudioTo16kMono,
} = require('./neri/browser-loader');

runtimeState.onPriorityChange = () => {
	skippedWordLyricSongs.clear();
	resetInterceptState();
};

// best-match.js has already loaded and captured baseFetch before patching fetch/XHR.
installApiInterceptors();

window.rnpLyricAlignerBridge = {
	version: PLUGIN_VERSION,
	apiVersion: API_VERSION,
	EVENTS: LA_EVENTS,
	getConfig: getPublicConfig,
	alignLyrics,
	notifyExternalWordLyrics,
	getPriorityOrder,
	setPriorityOrder,
	isAutoBestEnabled: autoBestLyricsEnabled,
	getBestMatchPriority,
	setBestMatchPriority,
	scoreWordLyricCandidate,
	selectBestWordLyricCandidate,
	resolveBestWordLyric,
	showWelcomeModal,
	predictLineAlignment,
	estimateLocalTempos,
	calibrateLineWithAudioEnvelope,
	splitEnglishWordToSyllables,
	isMetadataLyricLine,
	isRapLine,
	detectSongLanguage,
	injectYrcIntoApiResponse,
	parseTtmlToYrcPayload,
	fetchAmllTtmlLyrics,
	decryptKrcBytes,
	parseKrcToYrcPayload,
	decryptQrcHex,
	parseQrcToYrcPayload,
	des3QrcTransform,
	bytesToHex,
	scoreExternalTrackCandidate,
	fetchKugouKrcLyrics,
	fetchQqQrcLyrics,
	checkLyricSourceAvailability,
	checkAllLyricSourcesAvailability,
	clearLegacyCache,
	getCacheStats,
	listCachedSongs,
	deleteCachedSong,
	clearCacheByCategory,
	trimTimingCacheToLimit,
	waitForTimingCacheReady,
	neri: {
		resampleTo16kMono,
		computeLogMelWindow,
		parsePronBin,
		ctcForceAlign,
		createNeriEngine,
		defaultNeriEngine,
		getLocalOnnxStatus,
		subscribeLocalOnnxStatus,
		refreshLocalOnnxCacheStatus,
		sha256Hex,
		importLocalOnnxAsset,
		initLocalOnnxEngine,
		clearLocalOnnxCache,
		decodeAudioTo16kMono,
		buildMirrorDownloadUrls,
	},
	clearCache: () => {
		runtimeState.stopStream();
		showStatus('缓存已清空');
		songYrcCache.clear();
		amllTtmlCache.clear();
		externalPlatformCache.clear();
		clearAllTimingStorage();
		emitLyricAlignerEvent(LA_EVENTS.CACHE_CLEARED, {
			scope: 'all',
			shouldReloadLyrics: true,
		});
	},
};

emitLyricAlignerEvent(LA_EVENTS.READY, { config: getPublicConfig() });
document.dispatchEvent(new Event('rnp-lyric-format-changed'));
window.setTimeout(() => {
	if (!window.currentLyrics?.contributors?.lyricSource?.externalAligner) {
		document.dispatchEvent(new Event('rnp-lyric-format-changed'));
	}
}, 1000);
if (typeof document !== 'undefined' && document.body && typeof window.setTimeout === 'function') {
	window.setTimeout(() => {
		showWelcomeModal(false);
	}, 1200);
}
if (localOnnxEnabled() && typeof window?.setTimeout === 'function') {
	window.setTimeout(() => {
		initLocalOnnxEngine({ allowDownload: false }).catch(() => {});
	}, 1000);
}

registerSettingsPanel();
