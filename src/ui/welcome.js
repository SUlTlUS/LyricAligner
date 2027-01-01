'use strict';

const {
	PLUGIN_VERSION,
	readSetting,
	writeSetting,
	openExternalUrl,
} = require('../config');

const WELCOME_SEEN_KEY = 'welcome-seen';
const WELCOME_MODAL_ID = 'lyric-aligner-welcome-modal';

const showWelcomeModal = (force = false) => {
	if (typeof document === 'undefined' || !document.body || typeof document.createElement !== 'function') {
		return false;
	}
	if (!force && readSetting(WELCOME_SEEN_KEY, '') === '1') {
		return false;
	}
	if (typeof document.getElementById === 'function' && document.getElementById(WELCOME_MODAL_ID)) {
		return false;
	}

	const overlay = document.createElement('div');
	overlay.id = WELCOME_MODAL_ID;
	overlay.setAttribute('role', 'dialog');
	overlay.setAttribute('aria-modal', 'true');
	overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(10,12,18,0.62);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI",system-ui,sans-serif;';

	const card = document.createElement('div');
	card.style.cssText = 'width:min(480px,100%);border-radius:16px;padding:22px 24px 20px;background:#1e2029;color:#f3f4f6;border:1px solid rgba(255,255,255,0.12);box-shadow:0 20px 60px rgba(0,0,0,0.45);display:flex;flex-direction:column;gap:14px;line-height:1.55;box-sizing:border-box;';

	const head = document.createElement('div');
	head.style.cssText = 'display:flex;align-items:center;gap:12px;';
	const logo = document.createElement('div');
	logo.style.cssText = 'width:40px;height:40px;border-radius:11px;background:linear-gradient(145deg,#0E4370 0%,#166298 55%,#1E86BA 100%);border:1px solid rgba(195,240,255,0.35);box-shadow:0 6px 16px rgba(14,67,112,0.30);display:flex;align-items:center;justify-content:center;flex-shrink:0;box-sizing:border-box;';
	logo.innerHTML = '<svg viewBox="0 0 32 32" width="24" height="24" aria-hidden="true"><rect x="4.6" y="12.2" width="3.0" height="7.6" rx="1.5" fill="#FFFFFF" fill-opacity="0.96"/><rect x="9.6" y="8.0" width="3.0" height="16.0" rx="1.5" fill="#FFFFFF" fill-opacity="0.96"/><rect x="14.4" y="5.4" width="3.2" height="21.2" rx="1.6" fill="#B8F2FF"/><rect x="19.4" y="8.6" width="3.0" height="14.8" rx="1.5" fill="#FFFFFF" fill-opacity="0.96"/><rect x="24.4" y="12.6" width="3.0" height="6.8" rx="1.5" fill="#FFFFFF" fill-opacity="0.96"/></svg>';
	const titleBox = document.createElement('div');
	titleBox.style.cssText = 'display:flex;flex-direction:column;gap:2px;min-width:0;';
	const titleRow = document.createElement('div');
	titleRow.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;';
	const titleEl = document.createElement('div');
	titleEl.style.cssText = 'font-size:18px;font-weight:800;letter-spacing:-0.01em;';
	titleEl.textContent = '欢迎使用 LyricAligner';
	const verBadge = document.createElement('span');
	verBadge.style.cssText = 'font-size:11px;font-weight:700;padding:1px 8px;border-radius:999px;background:rgba(255,255,255,0.10);color:#d1d5db;';
	verBadge.textContent = 'v' + PLUGIN_VERSION;
	titleRow.append(titleEl, verBadge);
	const subEl = document.createElement('div');
	subEl.style.cssText = 'font-size:12.5px;color:#9ca3af;';
	subEl.textContent = '网易云逐字歌词助手 · 快速上手';
	titleBox.append(titleRow, subEl);
	head.append(logo, titleBox);

	const makeStep = (num, title, desc) => {
		const row = document.createElement('div');
		row.style.cssText = 'display:flex;gap:10px;padding:10px 12px;border-radius:11px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.07);';
		const numEl = document.createElement('div');
		numEl.style.cssText = 'width:22px;height:22px;border-radius:50%;background:rgba(255,59,48,0.20);color:#ff6b63;font-size:12px;font-weight:700;display:flex;align-items:center;justify-content:center;flex-shrink:0;margin-top:2px;';
		numEl.textContent = String(num);
		const body = document.createElement('div');
		body.style.cssText = 'display:flex;flex-direction:column;gap:2px;font-size:12.5px;';
		const tEl = document.createElement('div');
		tEl.style.cssText = 'font-weight:700;color:#f9fafb;';
		tEl.textContent = title;
		const dEl = document.createElement('div');
		dEl.style.cssText = 'color:#b5bcc8;';
		dEl.textContent = desc;
		body.append(tEl, dEl);
		row.append(numEl, body);
		return row;
	};

	const steps = document.createElement('div');
	steps.style.cssText = 'display:flex;flex-direction:column;gap:8px;';
	steps.append(
		makeStep(1, '自动匹配多个歌词源（默认开启，可随时关闭）', '播歌时会并发检索网易云、AMLL 歌词库（仅发数字歌曲 ID）、QQ 音乐（歌名 + 第一艺人）和酷狗音乐（歌名 + 第一艺人 + 时长 ms）；不含账号凭据或音频。如需关闭，可在设置页左栏切换。'),
		makeStep(2, '端侧模型生成（按需手动下载）', '已内置 ONNX Runtime Web 运行时，不会在启动时自动联网下载模型。需要时请在设置页点击「下载 / 加载」获取模型（INT8 约 2.3 MB / FP32 约 7.5 MB）与发音词典（约 4.0 MB），默认源强制校验 SHA-256。所有已生成的歌词（最多 500 首，含歌词文本与歌名/艺人）仅保存在本地 IndexedDB，可在设置页分类管理。'),
	);

	const weightHint = document.createElement('div');
	weightHint.style.cssText = 'font-size:11.5px;color:#9ca3af;line-height:1.5;';
	weightHint.textContent = '对齐模型权重来源于 cwuom/neri-lyric-alignment（CC BY-NC-SA 4.0），本插件不内置权重文件。';

	const linksRow = document.createElement('div');
	linksRow.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;';
	const makeBtn = (label, primary = false) => {
		const b = document.createElement('button');
		b.type = 'button';
		b.textContent = label;
		b.style.cssText = primary
			? 'border:none;border-radius:9px;padding:7px 16px;background:#ff3b30;color:#fff;font-size:13px;font-weight:700;cursor:pointer;'
			: 'border:1px solid rgba(255,255,255,0.14);border-radius:9px;padding:6px 12px;background:rgba(255,255,255,0.06);color:#e5e7eb;font-size:12px;font-weight:600;cursor:pointer;';
		return b;
	};
	const repoBtn = makeBtn('项目主页');
	repoBtn.addEventListener('click', () => openExternalUrl('https://github.com/SUlTlUS/LyricAligner'));
	const pteWeightsBtn = makeBtn('原版权重 (PTE)');
	pteWeightsBtn.addEventListener('click', () => openExternalUrl('https://github.com/cwuom/neri-lyric-alignment'));
	const onnxWeightsBtn = makeBtn('转换后权重 (ONNX)');
	onnxWeightsBtn.addEventListener('click', () => openExternalUrl('https://github.com/SUlTlUS/LyricAligner/tree/main/models'));
	const issueBtn = makeBtn('问题反馈');
	issueBtn.addEventListener('click', () => openExternalUrl('https://github.com/SUlTlUS/LyricAligner/issues'));
	linksRow.append(repoBtn, pteWeightsBtn, onnxWeightsBtn, issueBtn);

	const footer = document.createElement('div');
	footer.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:10px;padding-top:4px;';
	const hint = document.createElement('span');
	hint.style.cssText = 'font-size:11.5px;color:#9ca3af;';
	hint.textContent = '之后可随时在插件设置顶部点击「使用说明」再次查看';
	const startBtn = makeBtn('开始使用', true);
	footer.append(hint, startBtn);

	const onKeyDown = (e) => {
		if (e?.key === 'Escape') dismiss();
	};
	const dismiss = () => {
		writeSetting(WELCOME_SEEN_KEY, '1');
		document.removeEventListener?.('keydown', onKeyDown);
		overlay.remove?.();
		if (overlay.parentNode?.removeChild) overlay.parentNode.removeChild(overlay);
	};
	startBtn.addEventListener('click', dismiss);
	overlay.addEventListener('click', (e) => {
		if (e?.target === overlay) dismiss();
	});
	document.addEventListener?.('keydown', onKeyDown);

	card.append(head, steps, weightHint, linksRow, footer);
	overlay.appendChild(card);
	document.body.appendChild(overlay);
	return true;
};

module.exports = {
	showWelcomeModal,
};
