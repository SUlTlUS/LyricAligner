'use strict';

const {
	PLUGIN_VERSION,
	TIMING_CACHE_VERSION,
	DEFAULT_ONNX_PRON_URL,
	LA_EVENTS,
	BEST_MATCH_SOURCES,
	BEST_MATCH_LABELS,
	PRIORITY_LABELS,
	runtimeState,
	songYrcCache,
	readSetting,
	writeSetting,
	isEnabled,
	showStatus,
	interceptApiEnabled,
	autoBestLyricsEnabled,
	localOnnxEnabled,
	getOnnxModelVariant,
	getDefaultOnnxModelUrl,
	getOnnxPronUrl,
	getPublicConfig,
	emitLyricAlignerEvent,
	getBestMatchPriority,
	setBestMatchPriority,
	openExternalUrl,
} = require('../config');
const {
	getCacheStats,
} = require('../cache');
const { amllTtmlCache } = require('../sources/amll');
const { externalPlatformCache } = require('../sources/external-common');
const { checkAllLyricSourcesAvailability } = require('../sources/best-match');
const { skippedWordLyricSongs } = require('../aligner');
const { showWelcomeModal } = require('./welcome');
const { SETTINGS_PANEL_CSS, makeToggleCard } = require('./settings-styles');
const { createCacheManagerCard } = require('./cache-manager');
const {
	subscribeLocalOnnxStatus,
	refreshLocalOnnxCacheStatus,
	importLocalOnnxAsset,
	initLocalOnnxEngine,
	clearLocalOnnxCache,
} = require('../neri/browser-loader');

const registerSettingsPanel = () => {
	if (typeof plugin !== 'undefined' && typeof plugin?.onConfig === 'function') {
		plugin.onConfig(() => {
			const wrap = document.createElement('div');
			wrap.className = 'hfa-cfg';

			const style = document.createElement('style');
			style.textContent = SETTINGS_PANEL_CSS;
			wrap.appendChild(style);

			// Header
			const header = document.createElement('div');
			header.className = 'hfa-header';
			const titleWrap = document.createElement('div');
			titleWrap.className = 'hfa-title-wrap';
			const titleEl = document.createElement('div');
			titleEl.className = 'hfa-title';
			titleEl.textContent = 'LyricAligner';
			const verBadge = document.createElement('span');
			verBadge.className = 'hfa-badge';
			verBadge.textContent = 'v' + PLUGIN_VERSION;
			titleWrap.append(titleEl, verBadge);

			const headerActions = document.createElement('div');
			headerActions.className = 'hfa-actions';
			const guideBtn = document.createElement('button');
			guideBtn.type = 'button';
			guideBtn.className = 'hfa-btn';
			guideBtn.textContent = '使用说明';
			guideBtn.addEventListener('click', () => showWelcomeModal(true));
			const repoBtn = document.createElement('button');
			repoBtn.type = 'button';
			repoBtn.className = 'hfa-btn';
			repoBtn.textContent = '项目主页';
			repoBtn.addEventListener('click', () => openExternalUrl('https://github.com/SUlTlUS/LyricAligner'));
			const issueBtn = document.createElement('button');
			issueBtn.type = 'button';
			issueBtn.className = 'hfa-btn';
			issueBtn.textContent = '问题反馈';
			issueBtn.addEventListener('click', () => openExternalUrl('https://github.com/SUlTlUS/LyricAligner/issues'));
			headerActions.append(guideBtn, repoBtn, issueBtn);
			header.append(titleWrap, headerActions);
			wrap.appendChild(header);

			// Two-column card grid
			const cols = document.createElement('div');
			cols.className = 'hfa-cols';

			// Left column: Plugin settings
			const pluginGroup = document.createElement('div');
			pluginGroup.className = 'hfa-group';
			const pluginTitle = document.createElement('div');
			pluginTitle.className = 'hfa-group-title';
			pluginTitle.textContent = '歌词设置';
			pluginGroup.appendChild(pluginTitle);

			pluginGroup.appendChild(makeToggleCard(
				'启用逐字歌词',
				'总开关。关闭后将暂停逐字歌词匹配与自动生成。',
				isEnabled(),
				(checked) => {
					writeSetting('enabled', checked);
					runtimeState.stopStream();
					if (!checked) {
						runtimeState.activeInterceptSongId = '';
						runtimeState.activeInterceptAbort?.abort();
						runtimeState.activeInterceptAbort = null;
					}
					emitLyricAlignerEvent(LA_EVENTS.CONFIG_CHANGED, {
						key: 'enabled',
						value: Boolean(checked),
						shouldReloadLyrics: true,
						config: getPublicConfig(),
					});
					document.dispatchEvent(new Event('rnp-lyric-format-changed'));
					probeSourcesAvailability();
				}
			));
			pluginGroup.appendChild(makeToggleCard(
				'兼容第三方歌词插件',
				'开启后，其他支持逐字歌词的插件也能使用本插件生成的歌词（切歌后生效）。',
				interceptApiEnabled(),
				(checked) => {
					writeSetting('intercept-api', checked);
					if (!checked) {
						runtimeState.activeInterceptSongId = '';
						runtimeState.activeInterceptAbort?.abort();
						runtimeState.activeInterceptAbort = null;
					}
					emitLyricAlignerEvent(LA_EVENTS.CONFIG_CHANGED, {
						key: 'interceptApi',
						value: Boolean(checked),
						shouldReloadLyrics: true,
						config: getPublicConfig(),
					});
					document.dispatchEvent(new Event('rnp-lyric-format-changed'));
				}
			));

			pluginGroup.appendChild(makeToggleCard(
				'自动使用最佳歌词',
				'自动检索网易云、AMLLDB、QQ 和酷狗歌词，若存在完美匹配的逐字歌词则自动优先采用。',
				autoBestLyricsEnabled(),
				(checked) => {
					writeSetting('auto-best-lyrics', checked);
					skippedWordLyricSongs.clear();
					runtimeState.activeInterceptSongId = '';
					runtimeState.activeInterceptAbort?.abort();
					runtimeState.activeInterceptAbort = null;
					emitLyricAlignerEvent(LA_EVENTS.CONFIG_CHANGED, {
						key: 'autoBestLyrics',
						value: Boolean(checked),
						shouldReloadLyrics: true,
						config: getPublicConfig(),
					});
					document.dispatchEvent(new Event('rnp-lyric-format-changed'));
				}
			));

			const bestMatchCard = document.createElement('div');
			bestMatchCard.className = 'hfa-card';
			const bestMatchBody = document.createElement('div');
			bestMatchBody.className = 'hfa-card-body';
			const bestMatchTitle = document.createElement('div');
			bestMatchTitle.className = 'hfa-card-title';
			bestMatchTitle.textContent = '歌词匹配优先级';
			const bestMatchDesc = document.createElement('div');
			bestMatchDesc.className = 'hfa-card-desc';
			bestMatchDesc.textContent = '在多个歌词源都存在高置信度匹配时，优先选择该歌词源的结果。';
			bestMatchBody.append(bestMatchTitle, bestMatchDesc);
			const bestMatchSelect = document.createElement('select');
			bestMatchSelect.className = 'hfa-input';
			bestMatchSelect.style.cssText = 'min-width:138px;flex-shrink:0;';
			for (const key of BEST_MATCH_SOURCES) {
				const opt = document.createElement('option');
				opt.value = key;
				opt.textContent = BEST_MATCH_LABELS[key] || key;
				bestMatchSelect.appendChild(opt);
			}
			bestMatchSelect.value = getBestMatchPriority();
			bestMatchSelect.addEventListener('change', () => {
				setBestMatchPriority(bestMatchSelect.value);
			});
			bestMatchCard.append(bestMatchBody, bestMatchSelect);
			pluginGroup.appendChild(bestMatchCard);

			// Lyric source availability card (replaces legacy manual priority list)
			const prioCard = document.createElement('div');
			prioCard.className = 'hfa-card col';
			const prioHead = document.createElement('div');
			prioHead.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;flex-wrap:wrap;';
			const prioTitle = document.createElement('div');
			prioTitle.className = 'hfa-card-title';
			prioTitle.textContent = '歌词来源状态';
			const prioProbeBtn = document.createElement('button');
			prioProbeBtn.type = 'button';
			prioProbeBtn.className = 'hfa-btn';
			prioProbeBtn.style.cssText = 'padding:3px 9px;font-size:11.5px;';
			prioProbeBtn.textContent = '重新检测';
			prioHead.append(prioTitle, prioProbeBtn);
			const prioDesc = document.createElement('div');
			prioDesc.className = 'hfa-card-desc';
			prioDesc.textContent = '查看各歌词来源当前的网络连接与就绪状态。';
			const prioList = document.createElement('div');
			prioList.style.cssText = 'display:flex;flex-direction:column;gap:6px;width:100%;margin-top:4px;';
			let sourceAvailability = {};
			let sourceProbeInFlight = false;
			const availabilityDisplayOrder = ['official', 'amll', 'qq', 'kugou', 'aligner'];
			const renderPriorityList = () => {
				prioList.innerHTML = '';
				availabilityDisplayOrder.forEach((key) => {
					const row = document.createElement('div');
					row.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;border-radius:8px;background:rgba(127,134,148,0.12);border:1px solid var(--hfa-border);';
					const label = document.createElement('span');
					label.style.cssText = 'font-size:12.5px;font-weight:600;';
					label.textContent = PRIORITY_LABELS[key] || key;
					const info = sourceAvailability[key];
					const badge = document.createElement('span');
					if (!info || info.status === 'checking') {
						badge.className = 'hfa-badge';
						badge.textContent = info?.label || '检测中…';
					} else if (info.status === 'ok') {
						badge.className = 'hfa-badge ok';
						badge.textContent = info.label;
					} else if (info.status === 'warn') {
						badge.className = 'hfa-badge warn';
						badge.textContent = info.label;
					} else if (info.status === 'disabled') {
						badge.className = 'hfa-badge';
						badge.textContent = info.label;
					} else {
						badge.className = 'hfa-badge off';
						badge.textContent = info.label || '不可用';
					}
					if (info?.detail) badge.title = info.detail;
					row.append(label, badge);
					prioList.appendChild(row);
				});
			};
			const probeSourcesAvailability = () => {
				if (sourceProbeInFlight) return;
				sourceProbeInFlight = true;
				prioProbeBtn.disabled = true;
				prioProbeBtn.textContent = '检测中…';
				const pending = {};
				for (const key of availabilityDisplayOrder) {
					pending[key] = { source: key, status: 'checking', label: '检测中…' };
				}
				sourceAvailability = pending;
				renderPriorityList();
				checkAllLyricSourcesAvailability()
					.then((results) => {
						sourceAvailability = results || {};
					})
					.catch(() => {})
					.finally(() => {
						sourceProbeInFlight = false;
						prioProbeBtn.disabled = false;
						prioProbeBtn.textContent = '重新检测';
						renderPriorityList();
					});
			};
			prioProbeBtn.addEventListener('click', () => probeSourcesAvailability());
			renderPriorityList();
			prioCard.append(prioHead, prioDesc, prioList);
			pluginGroup.appendChild(prioCard);

			// Right column: On-device model settings
			const serverGroup = document.createElement('div');
			serverGroup.className = 'hfa-group';
			const onnxTitle = document.createElement('div');
			onnxTitle.className = 'hfa-group-title';
			onnxTitle.textContent = '端侧歌词生成';
			serverGroup.appendChild(onnxTitle);

			serverGroup.appendChild(makeToggleCard(
				'开启端侧生成',
				'没有现成逐字歌词时，直接在本地根据歌声实时生成逐字歌词，无需联网或安装额外软件。',
				localOnnxEnabled(),
				(checked) => {
					writeSetting('local-onnx-enabled', checked);
					emitLyricAlignerEvent(LA_EVENTS.CONFIG_CHANGED, {
						key: 'localOnnxEnabled',
						value: Boolean(checked),
						shouldReloadLyrics: true,
						config: getPublicConfig(),
					});
					if (checked) {
						initLocalOnnxEngine().catch(() => {});
					}
				}
			));

			const onnxCard = document.createElement('div');
			onnxCard.className = 'hfa-card col';
			const onnxHead = document.createElement('div');
			onnxHead.style.display = 'flex';
			onnxHead.style.alignItems = 'center';
			onnxHead.style.justifyContent = 'space-between';
			onnxHead.style.gap = '8px';
			const onnxCardTitle = document.createElement('div');
			onnxCardTitle.className = 'hfa-card-title';
			onnxCardTitle.textContent = '模型与发音词典';
			const onnxBadge = document.createElement('span');
			onnxBadge.className = 'hfa-badge';
			onnxBadge.textContent = '未加载';
			onnxHead.append(onnxCardTitle, onnxBadge);
			const onnxStatusDesc = document.createElement('div');
			onnxStatusDesc.className = 'hfa-card-desc';
			onnxStatusDesc.textContent = '点击「下载 / 加载」自动获取模型与发音词典，也可手动导入本地文件。';

			const variantRow = document.createElement('div');
			variantRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;flex-wrap:wrap;';
			const variantLabel = document.createElement('span');
			variantLabel.className = 'hfa-card-desc';
			variantLabel.textContent = '模型版本';
			const variantSelect = document.createElement('select');
			variantSelect.className = 'hfa-input';
			variantSelect.style.cssText = 'flex:1;min-width:190px;';
			for (const [val, text] of [
				['int8', '轻量版（INT8 · 2.3 MB，推荐，速度快）'],
				['fp32', '标准版（FP32 · 7.5 MB，精度略高）'],
			]) {
				const opt = document.createElement('option');
				opt.value = val;
				opt.textContent = text;
				variantSelect.appendChild(opt);
			}
			variantSelect.value = getOnnxModelVariant();
			variantRow.append(variantLabel, variantSelect);

			const onnxActions = document.createElement('div');
			onnxActions.className = 'hfa-actions';
			const modelFileInput = document.createElement('input');
			modelFileInput.type = 'file';
			modelFileInput.accept = '.onnx';
			modelFileInput.style.display = 'none';
			modelFileInput.addEventListener('change', async () => {
				const f = modelFileInput.files?.[0];
				if (!f) return;
				try {
					await importLocalOnnxAsset('model', await f.arrayBuffer());
					showStatus('已导入模型：' + f.name);
				} catch (err) {
					showStatus('导入模型失败：' + (err?.message || err));
				} finally {
					modelFileInput.value = '';
				}
			});
			const pronFileInput = document.createElement('input');
			pronFileInput.type = 'file';
			pronFileInput.accept = '.bin';
			pronFileInput.style.display = 'none';
			pronFileInput.addEventListener('change', async () => {
				const f = pronFileInput.files?.[0];
				if (!f) return;
				try {
					await importLocalOnnxAsset('pron', await f.arrayBuffer());
					showStatus('已导入发音词典：' + f.name);
				} catch (err) {
					showStatus('导入发音词典失败：' + (err?.message || err));
				} finally {
					pronFileInput.value = '';
				}
			});

			const importModelBtn = document.createElement('button');
			importModelBtn.type = 'button';
			importModelBtn.className = 'hfa-btn';
			importModelBtn.textContent = '导入模型';
			importModelBtn.addEventListener('click', () => modelFileInput.click());

			const importPronBtn = document.createElement('button');
			importPronBtn.type = 'button';
			importPronBtn.className = 'hfa-btn';
			importPronBtn.textContent = '导入发音词典';
			importPronBtn.addEventListener('click', () => pronFileInput.click());

			const initOnnxBtn = document.createElement('button');
			initOnnxBtn.type = 'button';
			initOnnxBtn.className = 'hfa-btn primary';
			initOnnxBtn.textContent = '下载 / 加载';
			initOnnxBtn.addEventListener('click', () => {
				initLocalOnnxEngine({ forceDownload: false }).catch(() => {});
			});

			const clearOnnxBtn = document.createElement('button');
			clearOnnxBtn.type = 'button';
			clearOnnxBtn.className = 'hfa-btn';
			clearOnnxBtn.textContent = '清空模型';
			clearOnnxBtn.addEventListener('click', () => {
				clearLocalOnnxCache().then(() => showStatus('已清空本地模型缓存'));
			});

			const weightSourceRow = document.createElement('div');
			weightSourceRow.className = 'hfa-card-desc';
			weightSourceRow.style.cssText = 'display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:2px;';
			const weightLabel = document.createElement('span');
			weightLabel.textContent = '权重来源：';
			const makeLinkBtn = (text, url) => {
				const b = document.createElement('button');
				b.type = 'button';
				b.textContent = text;
				b.style.cssText = 'border:none;background:none;padding:0;color:var(--hfa-accent,#3b82f6);font-size:inherit;cursor:pointer;text-decoration:underline;';
				b.addEventListener('click', () => openExternalUrl(url));
				return b;
			};
			const sep = document.createElement('span');
			sep.textContent = '·';
			const sep2 = document.createElement('span');
			sep2.textContent = '·';
			weightSourceRow.append(
				weightLabel,
				makeLinkBtn('原版 PTE (cwuom/neri-lyric-alignment · CC BY-NC-SA 4.0)', 'https://github.com/cwuom/neri-lyric-alignment'),
				sep,
				makeLinkBtn('转换后 ONNX', 'https://github.com/SUlTlUS/LyricAligner/tree/main/models'),
				sep2,
				makeLinkBtn('转换工具 (pte-to-onnx)', 'https://github.com/SUlTlUS/pte-to-onnx'),
			);

			onnxActions.append(importModelBtn, importPronBtn, initOnnxBtn, clearOnnxBtn, modelFileInput, pronFileInput);
			onnxCard.append(onnxHead, onnxStatusDesc, variantRow, onnxActions, weightSourceRow);
			serverGroup.appendChild(onnxCard);

			subscribeLocalOnnxStatus((st) => {
				if (st.state === 'ready') {
					onnxBadge.className = 'hfa-badge ok';
					onnxBadge.textContent = '已就绪';
				} else if (st.state === 'loading') {
					onnxBadge.className = 'hfa-badge warn';
					onnxBadge.textContent = '加载中…';
				} else if (st.state === 'error') {
					onnxBadge.className = 'hfa-badge off';
					onnxBadge.textContent = '未配置';
				} else {
					onnxBadge.className = 'hfa-badge';
					onnxBadge.textContent = (st.hasModel && st.hasPron) ? '已导入' : '未加载';
				}
				onnxStatusDesc.textContent = st.message || '点击「下载 / 加载」自动获取模型与发音词典，也可手动导入本地文件。';
			});
			refreshLocalOnnxCacheStatus().catch(() => {});

			// Collapsible custom download URL settings
			const details = document.createElement('details');
			details.className = 'hfa-details';
			const summary = document.createElement('summary');
			summary.textContent = '自定义下载地址（高级）';
			const advBody = document.createElement('div');
			advBody.className = 'hfa-details-body';

			const onnxModelUrlLabel = document.createElement('label');
			onnxModelUrlLabel.className = 'hfa-field';
			onnxModelUrlLabel.textContent = '模型文件下载地址（可选）';
			const onnxModelUrlInput = document.createElement('input');
			onnxModelUrlInput.type = 'text';
			onnxModelUrlInput.className = 'hfa-input';
			onnxModelUrlInput.value = readSetting('onnx-model-url', '');
			onnxModelUrlInput.placeholder = getDefaultOnnxModelUrl(getOnnxModelVariant());
			onnxModelUrlInput.addEventListener('change', () => {
				writeSetting('onnx-model-url', onnxModelUrlInput.value.trim());
			});
			onnxModelUrlLabel.appendChild(onnxModelUrlInput);

			variantSelect.addEventListener('change', () => {
				const nextVariant = variantSelect.value === 'fp32' ? 'fp32' : 'int8';
				writeSetting('onnx-model-variant', nextVariant);
				onnxModelUrlInput.placeholder = getDefaultOnnxModelUrl(nextVariant);
				emitLyricAlignerEvent(LA_EVENTS.CONFIG_CHANGED, {
					key: 'localOnnxVariant',
					value: nextVariant,
					shouldReloadLyrics: false,
					config: getPublicConfig(),
				});
				refreshLocalOnnxCacheStatus().catch(() => {});
				if (localOnnxEnabled()) {
					initLocalOnnxEngine({ forceDownload: false }).catch(() => {});
				}
			});

			const onnxPronUrlLabel = document.createElement('label');
			onnxPronUrlLabel.className = 'hfa-field';
			onnxPronUrlLabel.textContent = '发音词典下载地址（默认官方源）';
			const onnxPronUrlInput = document.createElement('input');
			onnxPronUrlInput.type = 'text';
			onnxPronUrlInput.className = 'hfa-input';
			onnxPronUrlInput.value = getOnnxPronUrl();
			onnxPronUrlInput.placeholder = DEFAULT_ONNX_PRON_URL;
			onnxPronUrlInput.addEventListener('change', () => {
				writeSetting('onnx-pron-url', onnxPronUrlInput.value.trim() || DEFAULT_ONNX_PRON_URL);
			});
			onnxPronUrlLabel.appendChild(onnxPronUrlInput);

			advBody.append(onnxModelUrlLabel, onnxPronUrlLabel);
			details.append(summary, advBody);
			serverGroup.appendChild(details);

			const stateCacheTitle = document.createElement('div');
			stateCacheTitle.className = 'hfa-group-title';
			stateCacheTitle.textContent = '状态与缓存';
			serverGroup.appendChild(stateCacheTitle);

			const statusCard = document.createElement('div');
			statusCard.className = 'hfa-card col';
			const statusBody = document.createElement('div');
			statusBody.className = 'hfa-card-body';
			const statusHeading = document.createElement('div');
			statusHeading.className = 'hfa-card-title';
			statusHeading.textContent = '当前状态';
			runtimeState.statusLabel = document.createElement('div');
			runtimeState.statusLabel.className = 'hfa-card-desc';
			runtimeState.statusLabel.textContent = runtimeState.status;
			const cacheStatsEl = document.createElement('div');
			cacheStatsEl.className = 'hfa-card-desc';
			const refreshCacheStats = () => {
				const s = getCacheStats();
				cacheStatsEl.textContent = s.legacy > 0
					? `已保存 ${s.current} 首歌曲 · ${s.legacy} 首旧版记录`
					: `已保存 ${s.current} 首歌曲`;
			};
			refreshCacheStats();
			statusBody.append(statusHeading, runtimeState.statusLabel, cacheStatsEl);
			statusCard.appendChild(statusBody);
			serverGroup.appendChild(statusCard);

			const { card: cacheCard } = createCacheManagerCard({
				onStatus: showStatus,
				onStatsChanged: refreshCacheStats,
				onClearAll: () => {
					window.rnpLyricAlignerBridge.clearCache();
					document.dispatchEvent(new Event('rnp-lyric-format-changed'));
				},
				getMemoryCacheCounts: () => ({
					amll: amllTtmlCache.size,
					external: externalPlatformCache.size,
					yrc: songYrcCache.size,
				}),
				onClearMemoryCache: () => {
					const total = amllTtmlCache.size + externalPlatformCache.size + songYrcCache.size;
					amllTtmlCache.clear();
					externalPlatformCache.clear();
					songYrcCache.clear();
					showStatus(total > 0 ? `已清理临时缓存 ${total} 条` : '临时缓存已为空');
				},
			});
			serverGroup.appendChild(cacheCard);

			cols.append(pluginGroup, serverGroup);
			wrap.appendChild(cols);

			probeSourcesAvailability();

			return wrap;
		});
	}
};

module.exports = {
	registerSettingsPanel,
};
