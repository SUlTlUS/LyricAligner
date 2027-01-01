'use strict';

const {
	TIMING_CACHE_LIMIT_OPTIONS,
	LA_EVENTS,
	writeSetting,
	getTimingCacheLimit,
	getPublicConfig,
	emitLyricAlignerEvent,
} = require('../config');
const {
	listCachedSongs,
	deleteCachedSong,
	clearCacheByCategory,
	clearLegacyCache,
	trimTimingCacheToLimit,
} = require('../cache');

const CATEGORY_TABS = [
	['all', '全部'],
	['online', '在线'],
	['local', '本地'],
	['legacy', '旧版'],
];

const formatKB = (bytes) => {
	const kb = (Number(bytes) || 0) / 1024;
	return kb >= 1024 ? `${(kb / 1024).toFixed(2)} MB` : `${kb.toFixed(1)} KB`;
};

const createCacheManagerCard = ({
	onStatus,
	onClearAll,
	getMemoryCacheCounts,
	onClearMemoryCache,
	onStatsChanged,
} = {}) => {
	let activeCategory = 'all';
	let queryText = '';

	const card = document.createElement('div');
	card.className = 'hfa-card col';

	// Header
	const head = document.createElement('div');
	head.style.display = 'flex';
	head.style.alignItems = 'center';
	head.style.justifyContent = 'space-between';
	head.style.gap = '8px';
	head.style.flexWrap = 'wrap';

	const titleWrap = document.createElement('div');
	titleWrap.className = 'hfa-title-wrap';
	const title = document.createElement('div');
	title.className = 'hfa-card-title';
	title.textContent = '已保存的歌词';
	const summaryBadge = document.createElement('span');
	summaryBadge.className = 'hfa-badge';
	titleWrap.append(title, summaryBadge);

	const refreshBtn = document.createElement('button');
	refreshBtn.type = 'button';
	refreshBtn.className = 'hfa-btn';
	refreshBtn.textContent = '刷新';
	head.append(titleWrap, refreshBtn);

	// Tabs
	const tabBar = document.createElement('div');
	tabBar.className = 'hfa-tabs';
	const tabButtons = new Map();
	for (const [key, label] of CATEGORY_TABS) {
		const btn = document.createElement('button');
		btn.type = 'button';
		btn.className = 'hfa-tab' + (key === activeCategory ? ' active' : '');
		btn.textContent = label;
		btn.addEventListener('click', () => {
			activeCategory = key;
			render();
		});
		tabButtons.set(key, { btn, label });
		tabBar.appendChild(btn);
	}

	// Search
	const searchInput = document.createElement('input');
	searchInput.type = 'text';
	searchInput.className = 'hfa-input';
	searchInput.placeholder = '搜索歌名或歌手…';
	searchInput.addEventListener('input', () => {
		queryText = String(searchInput.value || '').trim().toLowerCase();
		render();
	});

	// Scrollable list
	const listEl = document.createElement('div');
	listEl.className = 'hfa-cache-list';

	// Memory / 3rd-party cache row
	const memRow = document.createElement('div');
	memRow.style.display = 'flex';
	memRow.style.alignItems = 'center';
	memRow.style.justifyContent = 'space-between';
	memRow.style.gap = '8px';
	memRow.style.flexWrap = 'wrap';
	const memDesc = document.createElement('div');
	memDesc.className = 'hfa-card-desc';
	const clearMemBtn = document.createElement('button');
	clearMemBtn.type = 'button';
	clearMemBtn.className = 'hfa-btn';
	clearMemBtn.textContent = '清理临时缓存';
	clearMemBtn.addEventListener('click', () => {
		if (typeof onClearMemoryCache === 'function') onClearMemoryCache();
		render();
	});
	memRow.append(memDesc, clearMemBtn);

	// Bottom actions
	const actionRow = document.createElement('div');
	actionRow.className = 'hfa-actions';

	const clearCatBtn = document.createElement('button');
	clearCatBtn.type = 'button';
	clearCatBtn.className = 'hfa-btn';
	clearCatBtn.textContent = '清理当前分类';
	clearCatBtn.addEventListener('click', () => {
		if (activeCategory === 'all' && typeof onClearAll === 'function') {
			onClearAll();
		} else {
			const removed = clearCacheByCategory(activeCategory);
			onStatus?.(removed > 0 ? `已清理当前分类 ${removed} 条缓存` : '当前分类没有可清理的缓存');
		}
		refresh();
	});

	const clearLegacyBtn = document.createElement('button');
	clearLegacyBtn.type = 'button';
	clearLegacyBtn.className = 'hfa-btn primary';
	clearLegacyBtn.textContent = '清理旧版';
	clearLegacyBtn.addEventListener('click', () => {
		const removed = clearLegacyCache();
		onStatus?.(removed > 0 ? `已清理 ${removed} 首旧版记录` : '没有可清理的旧版记录');
		refresh();
	});

	const clearAllBtn = document.createElement('button');
	clearAllBtn.type = 'button';
	clearAllBtn.className = 'hfa-btn';
	clearAllBtn.textContent = '清空全部';
	clearAllBtn.addEventListener('click', () => {
		if (typeof onClearAll === 'function') onClearAll();
		else clearCacheByCategory('all');
		refresh();
	});

	actionRow.append(clearCatBtn, clearLegacyBtn, clearAllBtn);

	const matchesCategory = (s) => {
		if (activeCategory === 'all') return true;
		if (activeCategory === 'legacy') return Boolean(s.isLegacy);
		return s.mode === activeCategory;
	};

	const render = () => {
		const allSongs = listCachedSongs();
		const counts = { all: allSongs.length, online: 0, local: 0, legacy: 0 };
		let totalLines = 0;
		let totalBytes = 0;
		for (const s of allSongs) {
			if (s.mode === 'local') counts.local += 1;
			else counts.online += 1;
			if (s.isLegacy) counts.legacy += 1;
			totalLines += s.alignedLines || 0;
			totalBytes += s.bytes || 0;
		}
		summaryBadge.textContent = `共 ${allSongs.length} 首 · ${totalLines} 行 · ${formatKB(totalBytes)}`;

		for (const [key, { btn, label }] of tabButtons.entries()) {
			btn.className = 'hfa-tab' + (key === activeCategory ? ' active' : '');
			btn.textContent = `${label} (${counts[key]})`;
		}

		if (typeof getMemoryCacheCounts === 'function') {
			const m = getMemoryCacheCounts() || {};
			memDesc.textContent = `临时缓存：AMLL ${m.amll || 0} 首 · QQ/酷狗 ${m.external || 0} 首 · 本地 ${m.yrc || 0} 首`;
		}

		const filtered = allSongs.filter((s) => {
			if (!matchesCategory(s)) return false;
			if (!queryText) return true;
			const hay = `${s.songName} ${s.artist} ${s.songId}`.toLowerCase();
			return hay.includes(queryText);
		});

		listEl.innerHTML = '';
		if (!filtered.length) {
			const empty = document.createElement('div');
			empty.className = 'hfa-card-desc';
			empty.style.padding = '8px 2px';
			empty.textContent = allSongs.length ? '没有找到匹配的歌曲' : '还没有保存过逐字歌词';
			listEl.appendChild(empty);
			return;
		}

		for (const s of filtered) {
			const row = document.createElement('div');
			row.className = 'hfa-cache-row';

			const meta = document.createElement('div');
			meta.className = 'hfa-cache-meta';

			const nameEl = document.createElement('div');
			nameEl.className = 'hfa-cache-name';
			nameEl.textContent = s.songName;

			const sub = document.createElement('div');
			sub.className = 'hfa-cache-sub';

			const modePill = document.createElement('span');
			modePill.className = 'hfa-pill' + (s.mode === 'local' ? ' local' : '');
			modePill.textContent = s.mode === 'local' ? '本地' : '在线';
			sub.appendChild(modePill);

			if (s.isLegacy) {
				const legPill = document.createElement('span');
				legPill.className = 'hfa-pill legacy';
				legPill.textContent = '旧版';
				sub.appendChild(legPill);
			}

			const info = document.createElement('span');
			const who = s.artist || (s.mode === 'online' ? `ID ${s.songId}` : '本地音频');
			info.textContent = `${who} · ${s.alignedLines}/${s.totalLines} 行`;
			sub.appendChild(info);

			meta.append(nameEl, sub);

			const delBtn = document.createElement('button');
			delBtn.type = 'button';
			delBtn.className = 'hfa-btn';
			delBtn.textContent = '删除';
			delBtn.addEventListener('click', () => {
				if (deleteCachedSong(s.songKey)) {
					onStatus?.(`已删除缓存：${s.songName}`);
					refresh();
				}
			});

			row.append(meta, delBtn);
			listEl.appendChild(row);
		}
	};

	const refresh = () => {
		render();
		onStatsChanged?.();
	};

	// Cache limit selector row
	const limitRow = document.createElement('div');
	limitRow.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;';
	const limitLabel = document.createElement('span');
	limitLabel.className = 'hfa-card-desc';
	limitLabel.textContent = '缓存上限（超出自动淘汰最久未播放）';
	const limitSelect = document.createElement('select');
	limitSelect.className = 'hfa-input';
	limitSelect.style.cssText = 'min-width:120px;flex-shrink:0;';
	const currentLimit = getTimingCacheLimit();
	const options = TIMING_CACHE_LIMIT_OPTIONS.includes(currentLimit)
		? TIMING_CACHE_LIMIT_OPTIONS
		: [...TIMING_CACHE_LIMIT_OPTIONS, currentLimit].sort((a, b) => a - b);
	for (const val of options) {
		const opt = document.createElement('option');
		opt.value = String(val);
		opt.textContent = val === 500 ? '500 首（默认）' : `${val} 首`;
		limitSelect.appendChild(opt);
	}
	limitSelect.value = String(currentLimit);
	limitSelect.addEventListener('change', () => {
		const next = Number(limitSelect.value) || 500;
		writeSetting('cache-limit', next);
		const trimmed = trimTimingCacheToLimit(next);
		emitLyricAlignerEvent(LA_EVENTS.CONFIG_CHANGED, {
			key: 'timingCacheLimit',
			value: next,
			shouldReloadLyrics: false,
			config: getPublicConfig(),
		});
		refresh();
		onStatus?.(trimmed > 0
			? `缓存上限已调整为 ${next} 首，已清理 ${trimmed} 首较旧缓存`
			: `缓存上限已调整为 ${next} 首`);
	});
	limitRow.append(limitLabel, limitSelect);

	refreshBtn.addEventListener('click', () => refresh());
	card.append(head, tabBar, searchInput, listEl, limitRow, memRow, actionRow);
	render();

	return { card, refresh };
};

module.exports = {
	createCacheManagerCard,
};
