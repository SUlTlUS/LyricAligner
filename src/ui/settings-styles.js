'use strict';

const SETTINGS_PANEL_CSS = `
.hfa-cfg {
	--hfa-card: rgba(127, 134, 148, 0.14);
	--hfa-card-hover: rgba(127, 134, 148, 0.20);
	--hfa-border: rgba(127, 134, 148, 0.16);
	--hfa-muted: rgba(127, 134, 148, 0.92);
	--hfa-accent: #ff3b30;
	--hfa-accent-hover: #e62e23;
	display: flex;
	flex-direction: column;
	gap: 16px;
	padding: 14px 12px 18px;
	font-size: 13px;
	line-height: 1.45;
	color: inherit;
}
.hfa-header {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: space-between;
	gap: 10px;
}
.hfa-title-wrap {
	display: flex;
	align-items: center;
	gap: 8px;
	flex-wrap: wrap;
}
.hfa-title {
	font-size: 20px;
	font-weight: 800;
	letter-spacing: -0.02em;
}
.hfa-badge {
	font-size: 11px;
	font-weight: 700;
	padding: 2px 8px;
	border-radius: 999px;
	background: var(--hfa-card);
	border: 1px solid var(--hfa-border);
	color: var(--hfa-muted);
}
.hfa-badge.ok {
	background: rgba(22, 163, 74, 0.16);
	border-color: transparent;
	color: #16a34a;
}
.hfa-badge.warn {
	background: rgba(217, 119, 6, 0.16);
	border-color: transparent;
	color: #d97706;
}
.hfa-badge.off {
	background: rgba(255, 59, 48, 0.15);
	border-color: transparent;
	color: var(--hfa-accent);
}
.hfa-prio-left {
	display: flex;
	align-items: center;
	gap: 6px;
	flex-wrap: wrap;
	min-width: 0;
}
.hfa-cols {
	display: grid;
	grid-template-columns: repeat(2, minmax(0, 1fr));
	gap: 16px;
}
@media (max-width: 680px) {
	.hfa-cols { grid-template-columns: 1fr; }
}
.hfa-group {
	display: flex;
	flex-direction: column;
	gap: 8px;
}
.hfa-group-title {
	font-size: 12px;
	font-weight: 700;
	color: var(--hfa-muted);
	padding-left: 2px;
}
.hfa-card {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 14px;
	padding: 13px 15px;
	border-radius: 12px;
	background: var(--hfa-card);
	border: 1px solid var(--hfa-border);
}
.hfa-card.col {
	flex-direction: column;
	align-items: stretch;
	gap: 10px;
}
.hfa-card-body {
	display: flex;
	flex-direction: column;
	gap: 3px;
	min-width: 0;
}
.hfa-card-title {
	font-size: 14px;
	font-weight: 600;
}
.hfa-card-desc {
	font-size: 12px;
	color: var(--hfa-muted);
}
.hfa-switch {
	position: relative;
	display: inline-block;
	width: 44px;
	height: 24px;
	flex-shrink: 0;
	cursor: pointer;
}
.hfa-switch input {
	position: absolute;
	opacity: 0;
	width: 0;
	height: 0;
}
.hfa-slider {
	position: absolute;
	inset: 0;
	border-radius: 999px;
	border: 2px solid rgba(108, 117, 131, 0.72);
	background: transparent;
	transition: background 0.18s ease, border-color 0.18s ease;
}
.hfa-slider::before {
	content: '';
	position: absolute;
	width: 14px;
	height: 14px;
	left: 3px;
	top: 3px;
	border-radius: 50%;
	background: rgba(108, 117, 131, 0.85);
	transition: transform 0.18s ease, background 0.18s ease, width 0.18s ease, height 0.18s ease, top 0.18s ease, left 0.18s ease;
}
.hfa-switch input:checked + .hfa-slider {
	background: var(--hfa-accent);
	border-color: var(--hfa-accent);
}
.hfa-switch input:checked + .hfa-slider::before {
	width: 18px;
	height: 18px;
	left: 1px;
	top: 1px;
	background: #ffffff;
	transform: translateX(20px);
}
.hfa-actions {
	display: flex;
	flex-wrap: wrap;
	gap: 8px;
	align-items: center;
}
.hfa-btn {
	border: 1px solid var(--hfa-border);
	background: var(--hfa-card);
	color: inherit;
	padding: 6px 12px;
	border-radius: 9px;
	font-size: 12px;
	font-weight: 600;
	cursor: pointer;
	transition: background 0.15s ease;
}
.hfa-btn:hover { background: var(--hfa-card-hover); }
.hfa-btn.primary {
	background: var(--hfa-accent);
	border-color: transparent;
	color: #ffffff;
}
.hfa-btn.primary:hover { background: var(--hfa-accent-hover); }
.hfa-details {
	border-radius: 12px;
	background: var(--hfa-card);
	border: 1px solid var(--hfa-border);
	padding: 10px 14px;
}
.hfa-details summary {
	cursor: pointer;
	font-weight: 600;
	font-size: 13px;
	color: var(--hfa-muted);
	user-select: none;
}
.hfa-details-body {
	display: flex;
	flex-direction: column;
	gap: 10px;
	margin-top: 12px;
}
.hfa-field {
	display: flex;
	flex-direction: column;
	gap: 4px;
	font-size: 12px;
	color: var(--hfa-muted);
}
.hfa-input {
	padding: 7px 10px;
	border-radius: 8px;
	border: 1px solid var(--hfa-border);
	background: rgba(127, 134, 148, 0.08);
	color: inherit;
	font-size: 12.5px;
}
.hfa-tabs {
	display: flex;
	flex-wrap: wrap;
	gap: 6px;
}
.hfa-tab {
	border: 1px solid var(--hfa-border);
	background: transparent;
	color: inherit;
	padding: 4px 10px;
	border-radius: 999px;
	font-size: 11.5px;
	font-weight: 600;
	cursor: pointer;
}
.hfa-tab:hover { background: var(--hfa-card-hover); }
.hfa-tab.active {
	background: var(--hfa-accent);
	border-color: transparent;
	color: #ffffff;
}
.hfa-cache-list {
	max-height: 240px;
	overflow-y: auto;
	display: flex;
	flex-direction: column;
	gap: 6px;
}
.hfa-cache-row {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	padding: 7px 10px;
	border-radius: 8px;
	background: rgba(127, 134, 148, 0.10);
	border: 1px solid var(--hfa-border);
}
.hfa-cache-meta {
	display: flex;
	flex-direction: column;
	gap: 2px;
	min-width: 0;
	flex: 1;
}
.hfa-cache-name {
	font-size: 12.5px;
	font-weight: 600;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.hfa-cache-sub {
	display: flex;
	align-items: center;
	gap: 6px;
	flex-wrap: wrap;
	font-size: 11px;
	color: var(--hfa-muted);
}
.hfa-pill {
	font-size: 10px;
	font-weight: 700;
	padding: 1px 6px;
	border-radius: 999px;
	background: rgba(59, 130, 246, 0.16);
	color: #3b82f6;
}
.hfa-pill.local {
	background: rgba(22, 163, 74, 0.16);
	color: #16a34a;
}
.hfa-pill.legacy {
	background: rgba(217, 119, 6, 0.16);
	color: #d97706;
}
`;

const makeToggleCard = (title, desc, checked, onChange) => {
	const card = document.createElement('div');
	card.className = 'hfa-card';
	const body = document.createElement('div');
	body.className = 'hfa-card-body';
	const t = document.createElement('div');
	t.className = 'hfa-card-title';
	t.textContent = title;
	const d = document.createElement('div');
	d.className = 'hfa-card-desc';
	d.textContent = desc;
	body.append(t, d);

	const sw = document.createElement('label');
	sw.className = 'hfa-switch';
	const input = document.createElement('input');
	input.type = 'checkbox';
	input.checked = Boolean(checked);
	input.addEventListener('change', () => onChange(input.checked));
	const slider = document.createElement('span');
	slider.className = 'hfa-slider';
	sw.append(input, slider);

	card.append(body, sw);
	return card;
};

module.exports = {
	SETTINGS_PANEL_CSS,
	makeToggleCard,
};
