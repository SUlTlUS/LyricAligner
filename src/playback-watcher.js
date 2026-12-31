'use strict';

const {
	MIN_LINE_LENGTH_MS,
	MAX_LINE_LENGTH_MS,
	runtimeState,
	showStatus,
} = require('./config');

let ownFanout;
const getChannelMux = () => {
	if (typeof channel === 'undefined' || !channel?.registerCall) return null;
	if (channel.registerCall.__rnpMultiplexer) return channel.registerCall.__rnpMultiplexer;
	if (typeof channel.registerCall !== 'function') return null;
	const listeners = new Map();
	const hooked = new Set();
	const mux = {
		addListener(name, cb, ch) {
			if (!listeners.has(name)) listeners.set(name, new Set());
			listeners.get(name).add(cb);
			if (!hooked.has(name)) {
				hooked.add(name);
				try {
					channel.registerCall(name, (...args) => {
						const set = listeners.get(name);
						if (!set) return;
						for (const fn of [...set]) {
							try { fn(...args); } catch (_) {}
						}
					}, ch);
				} catch (_) {}
			}
		},
		removeListener(name, cb) {
			const set = listeners.get(name);
			if (set) set.delete(cb);
		},
	};
	try { channel.registerCall.__rnpMultiplexer = mux; } catch (_) {}
	return mux;
};

const watchPlayback = ({ songId, jobs, signal, aligned, submit, onAdvance }) => {
	const mux = getChannelMux();
	if (!mux || !channel.call || signal?.aborted) {
		showStatus('播放接口不可用');
		return { getCurrentPlayMs: () => null };
	}
	const report = action => showStatus(action + ' · 已缓存 ' + aligned.size + ' / ' + jobs.length + ' 行');
	report('等待播放器音频');
	const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
	let receiving = false;
	let cursor = null;
	let ptsActive = false;
	let lastProgress = null;
	let lastProgressWall = 0;
	let lastAudioWall = 0;
	let retryTimer = null;
	let currentPlayMs = null;
	let seekTargetMs = null;
	let seekUntilMs = 0;
	let active = null;
	let pending = Promise.resolve();
	let queued = 0;
	let closed = false;
	const onSeek = (...args) => {
		active = null;
		cursor = null;
		let targetSec = NaN;
		for (const candidate of [args[3], args[1], args[0]]) {
			const num = Number(candidate);
			if (candidate !== null && candidate !== undefined && candidate !== '' && Number.isFinite(num) && num >= 0) {
				targetSec = num;
				break;
			}
		}
		if (Number.isFinite(targetSec)) {
			seekTargetMs = targetSec * 1000;
			seekUntilMs = nowMs() + 800;
			currentPlayMs = seekTargetMs;
			lastProgress = { frame: Math.round(targetSec * 48000), wallMs: nowMs() };
			onAdvance?.(currentPlayMs);
		}
	};
	const onPlayState = (_, value) => {
		const action = String(value ?? '').toLowerCase().split('|').pop();
		if (action === 'pause') {
			active = null;
			cursor = null;
		}
	};
	const progress = (_, seconds) => {
		const frame = Math.round(Number(seconds) * 48000);
		if (!Number.isFinite(frame) || frame < 0) return;
		currentPlayMs = Number(seconds) * 1000;
		const now = nowMs();
		lastProgressWall = now;
		let jumped = false;
		if (ptsActive) {
			if (lastProgress !== null) {
				const wallDelta = now - lastProgress.wallMs;
				if (wallDelta >= 0 && wallDelta < 2000) {
					const expected = lastProgress.frame + Math.round(wallDelta * 48);
					jumped = Math.abs(frame - expected) > 16800; // > 350 ms deviation from wall clock
				}
			}
			lastProgress = { frame, wallMs: now };
			if (jumped) {
				cursor = null;
				active = null;
				seekTargetMs = frame / 48;
				seekUntilMs = now + 800;
			}
		} else {
			jumped = cursor !== null && Math.abs(frame - cursor) > 12000;
			lastProgress = { frame, wallMs: now };
			if (cursor === null || jumped) {
				cursor = frame;
				active = null;
				if (jumped) {
					seekTargetMs = frame / 48;
					seekUntilMs = now + 800;
				}
			}
		}
		onAdvance?.(currentPlayMs);
	};
	const audio = packet => {
		if (closed || !packet?.data?.byteLength || packet.data.byteLength % 4) return;
		lastAudioWall = nowMs();
		const hasRawPts = packet?.pts !== null && packet?.pts !== undefined && packet?.pts !== '';
		const rawPts = hasRawPts ? Number(packet.pts) : NaN;
		if (Number.isFinite(rawPts) && rawPts >= 0) {
			if (seekTargetMs !== null) {
				if (nowMs() < seekUntilMs && Math.abs(rawPts - seekTargetMs) > 1500) {
					// Drop stale pre-seek tail packet without touching cursor or currentPlayMs.
					return;
				}
				seekTargetMs = null;
			}
			ptsActive = true;
			currentPlayMs = rawPts;
			const ptsFrame = Math.round(rawPts * 48);
			if (cursor === null) {
				cursor = ptsFrame;
			} else {
				const gap = ptsFrame - cursor;
				if (gap < -1680 || gap > 9600) {
					// Discontinuity: backward > 35 ms or forward > 200 ms -> treat as seek.
					active = null;
					cursor = ptsFrame;
				} else if (gap > 1680) {
					// Short forward gap (35-200 ms): advance cursor, leaving zero-filled silence
					// in active.samples without dropping the line.
					cursor = ptsFrame;
				}
				// Tiny jitter (|gap| <= 35 ms): keep sample-counted cursor continuous.
			}
		} else if (cursor === null) {
			return;
		}
		if (!receiving) {
			receiving = true;
			report('正在接收播放缓冲');
		}
		const stereo = new Int16Array(packet.data);
		const end = cursor + stereo.length / 2;
		const enqueue = (job, samples) => {
			// Bound the queue when inference falls behind short consecutive lines.
			if (queued >= 4) return;
			queued++;
			pending = pending.then(() => {
				if (!closed && !aligned.has(job.idx)) return submit(job, samples, () => !closed);
			}).catch(err => {
				if (!closed) {
					showStatus('对齐失败，请检查本机服务');
					console.debug('[LyricAligner] PCM alignment failed', err);
				}
			}).finally(() => { queued--; });
		};
		for (const job of jobs) {
			const first = job.start * 48;
			if (first >= end) break;
			const last = first + job.length * 48;
			if (last <= cursor || aligned.has(job.idx)) {
				if (active?.job === job && !aligned.has(job.idx)) {
					const { samples } = active;
					active = null;
					enqueue(job, samples);
				}
				continue;
			}
			// Reject partial lines after a seek, including a seek into the same line.
			if (first >= cursor) active = { job, samples: new Int16Array(last - first) };
			if (active?.job !== job) continue;
			for (let f = Math.max(cursor, first); f < Math.min(end, last); f++) {
				const i = (f - cursor) * 2;
				active.samples[f - first] = (stereo[i] + stereo[i + 1]) >> 1;
			}
			if (end >= last) {
				const { samples } = active;
				active = null;
				enqueue(job, samples);
			}
		}
		cursor = end;
	};
	const stop = (keepAudioEnabled = false) => {
		if (closed) return;
		closed = true;
		active = null;
		if (retryTimer !== null) {
			window.clearInterval?.(retryTimer);
			retryTimer = null;
		}
		mux.removeListener('audioplayer.onPlayProgress', progress);
		mux.removeListener('audioplayer.onAudioData', audio);
		mux.removeListener('audioplayer.onSeek', onSeek);
		mux.removeListener('audioplayer.onPlayState', onPlayState);
		signal?.removeEventListener('abort', stop);
		if (runtimeState.stopStream === stop) runtimeState.stopStream = () => {};
		// The native switch is shared with visualizers. Never turn off another listener.
		if (keepAudioEnabled !== true
			&& !window.legacyNativeCmder?._envAdapter?.registerCallStubs?.['audioplayer.onAudioData']?.websdk
			&& !sharedAudio) channel.call('audioplayer.enableAudioData', () => {}, [0]);
	};
	const previous = window.legacyNativeCmder?._envAdapter?.registerCallStubs?.['audioplayer.onAudioData']?.nej;
	const sharedAudio = previous && previous !== ownFanout;
	runtimeState.stopStream = stop;
	signal?.addEventListener('abort', stop, { once: true });
	mux.addListener('audioplayer.onPlayProgress', progress, channel);
	mux.addListener('audioplayer.onAudioData', audio, channel);
	mux.addListener('audioplayer.onSeek', onSeek, channel);
	mux.addListener('audioplayer.onPlayState', onPlayState, channel);
	if (!previous) ownFanout = window.legacyNativeCmder?._envAdapter?.registerCallStubs?.['audioplayer.onAudioData']?.nej;
	channel.call('audioplayer.enableAudioData', () => {}, [1]);
	if (typeof window.setInterval === 'function') {
		retryTimer = window.setInterval(() => {
			if (closed) return;
			const now = nowMs();
			const audioStale = !receiving || (lastProgressWall > 0 && now - lastProgressWall < 2000 && now - lastAudioWall > 1500);
			if (audioStale) {
				channel.call('audioplayer.enableAudioData', () => {}, [1]);
			}
		}, 1500);
	}
	return { getCurrentPlayMs: () => currentPlayMs };
};

module.exports = {
	getChannelMux,
	watchPlayback,
};
