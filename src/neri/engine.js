'use strict';

// Clean-room MIT in-process Neri ONNX lyric alignment engine.
const {
	SR,
	MELS,
	WIN_FRAMES,
	OUT_FRAMES,
	FRAME_MS,
	resampleTo16kMono,
	computeLogMelWindow,
} = require('./mel');
const { audioBuffer, decodeUcBuffer, mixChannels } = require('./audio');
const { parsePronBin } = require('./pron');
const { ctcForceAlign } = require('./ctc-align');

const WIN_SAMPLES = 20 * SR; // 320,000 samples (20s)
const HOP_SAMPLES = 16 * SR; // 256,000 samples (16s), 2s edge crop on overlap
const CROP_FRAMES = 100; // 2s @ 50 fps

const normalizeRms = (pcm16k, targetRms = 0.1, maxGain = 20) => {
	const n = pcm16k ? pcm16k.length : 0;
	if (!n) return pcm16k;
	let sumSq = 0;
	for (let i = 0; i < n; i += 1) {
		const v = pcm16k[i];
		sumSq += v * v;
	}
	const rms = Math.sqrt(sumSq / n);
	if (rms <= 1e-5) return pcm16k;
	const gain = Math.min(maxGain, targetRms / (rms + 1e-6));
	if (Math.abs(gain - 1) < 0.02) return pcm16k;
	const out = new Float32Array(n);
	for (let i = 0; i < n; i += 1) out[i] = pcm16k[i] * gain;
	return out;
};

const createNeriEngine = ({ runMel = null, pronBuffer = null } = {}) => {
	let backend = null;
	let melRunner = typeof runMel === 'function' ? runMel : null;
	let pronDict = pronBuffer ? parsePronBin(pronBuffer) : null;

	const configure = ({ worker = null, runMel: nextRunner, pronBuffer: nextPron, pronDict: nextDict } = {}) => {
		if (backend && backend !== worker) backend.dispose();
		backend = worker;
		if (nextRunner !== undefined) {
			melRunner = typeof nextRunner === 'function' ? nextRunner : null;
		}
		if (nextDict !== undefined) {
			pronDict = nextDict || null;
		} else if (nextPron !== undefined) {
			pronDict = nextPron ? parsePronBin(nextPron) : null;
		}
	};

	const isReady = () => backend ? backend.isReady() : Boolean(melRunner && pronDict);

	const runWindow = async (pcm16k, offsetSamples) => {
		const mel = computeLogMelWindow(pcm16k, offsetSamples, WIN_FRAMES);
		const raw = await melRunner(mel, [1, MELS, WIN_FRAMES]);
		if (raw instanceof Float32Array) return raw;
		if (ArrayBuffer.isView(raw)) return new Float32Array(raw.buffer, raw.byteOffset, Math.floor(raw.byteLength / 4));
		return Float32Array.from(raw);
	};

	const alignLinePcm = async ({ pcm, sampleRate = 48000, channels = 1, lineStartMs = 0, lineLengthMs = 0, text = '', lang = 'zh' }) => {
		if (!isReady() || !text) return null;
		const pcm16k = normalizeRms(resampleTo16kMono(pcm, sampleRate, channels));
		if (!pcm16k.length) return null;
		const units = pronDict.textToUnits(text, lang);
		if (!units.length) return null;

		const rawOut = await runWindow(pcm16k, 0);
		const estFrames = Math.ceil((lineLengthMs > 0 ? lineLengthMs : (pcm16k.length / SR) * 1000) / FRAME_MS);
		const frameCount = Math.max(1, Math.min(OUT_FRAMES, estFrames));
		const spans = ctcForceAlign(rawOut, units, { lineStartMs, frameCount, frameMs: FRAME_MS });
		return spans.length ? spans : null;
	};

	const alignFullAudio = async ({ signal, onProgress, planes, pcm, pcm16k: preResampled, sampleRate = SR, channels = 1, lines = [], lang = 'zh' }) => {
		if (!isReady() || !Array.isArray(lines) || !lines.length) return new Map();
		if (signal?.aborted) return new Map();
		onProgress?.({ stage: 'prepare' });
		const rawPcm16k = planes ? mixChannels(planes, sampleRate) : (preResampled && typeof preResampled.length === 'number')
			? preResampled
			: resampleTo16kMono(pcm, sampleRate, channels);
		if (!rawPcm16k.length) return new Map();
		const pcm16k = normalizeRms(rawPcm16k);

		const totalFrames = Math.max(1, Math.ceil((pcm16k.length / SR) * 50));
		const stitched = new Float32Array(totalFrames * 128);

		const total = 1 + Math.ceil(Math.max(0, pcm16k.length - WIN_SAMPLES) / HOP_SAMPLES);
		const reportWindow = completed => onProgress?.({ stage: 'inference', completed, total });
		reportWindow(0);
		if (pcm16k.length <= WIN_SAMPLES) {
			if (typeof setTimeout === 'function') await new Promise(resolve => setTimeout(resolve, 0));
			if (signal?.aborted) return new Map();
			const wOut = await runWindow(pcm16k, 0);
			stitched.set(wOut.subarray(0, Math.min(wOut.length, stitched.length)));
			reportWindow(1);
		} else {
			let startSample = 0;
			let windowIdx = 0;
			while (startSample < pcm16k.length) {
				if (typeof setTimeout === 'function') await new Promise(resolve => setTimeout(resolve, 0));
				if (signal?.aborted) return new Map();
				const wOut = await runWindow(pcm16k, startSample);
				const baseFrame = Math.floor(startSample / (SR / 50));
				const skipStart = windowIdx === 0 ? 0 : CROP_FRAMES;
				const isLast = startSample + WIN_SAMPLES >= pcm16k.length;
				const keepEnd = isLast ? OUT_FRAMES : OUT_FRAMES - CROP_FRAMES;
				for (let f = skipStart; f < keepEnd; f += 1) {
					const dstF = baseFrame + f;
					if (dstF >= totalFrames) break;
					stitched.set(wOut.subarray(f * 128, (f + 1) * 128), dstF * 128);
				}
				reportWindow(windowIdx + 1);
				if (isLast) break;
				startSample += HOP_SAMPLES;
				windowIdx += 1;
			}
		}

		onProgress?.({ stage: 'align', total: lines.length });
		const results = new Map();
		for (let i = 0; i < lines.length; i += 1) {
			const line = lines[i];
			const text = String(line?.originalLyric ?? line?.text ?? '').trim();
			if (!text) continue;
			const startMs = Math.max(0, Number(line?.time ?? line?.start ?? 0));
			const durMs = Math.max(20, Number(line?.duration ?? line?.length ?? 4000));
			const f0 = Math.max(0, Math.floor(startMs / FRAME_MS));
			const f1 = Math.min(totalFrames, Math.ceil((startMs + durMs) / FRAME_MS));
			if (f1 <= f0) continue;
			const units = pronDict.textToUnits(text, lang);
			if (!units.length) continue;
			const slice = stitched.subarray(f0 * 128, f1 * 128);
			const spans = ctcForceAlign(slice, units, {
				lineStartMs: startMs,
				frameCount: f1 - f0,
				frameMs: FRAME_MS,
			});
			if (spans.length) results.set(i, spans);
		}
		return results;
	};

	return {
		configure,
		isReady,
		// Exercise the same FFT, mel filters and ONNX session as real audio.
		async warmup() {
			const output = await runWindow(new Float32Array(WIN_SAMPLES), 0);
			if (output.length !== OUT_FRAMES * 128) throw new Error('模型预热输出尺寸异常');
		},
		decodeCache: async (bytes, signal) => {
			if (!backend) return decodeUcBuffer(bytes);
			const buffer = audioBuffer(bytes, true);
			return backend.call('decodeCache', { buffer, signal }, [buffer]);
		},
		alignLinePcm: args => backend ? backend.call('alignLinePcm', args) : alignLinePcm(args),
		alignFullAudio: args => {
			if (!backend) return alignFullAudio(args);
			// Only the internal decoder hands over ownership. Callers supplying
			// pcm16k or streaming samples may still need them after cancellation.
			const transfer = args.planes ? [...new Set(args.planes.map(p => p.buffer))] : [];
			return backend.call('alignFullAudio', args, transfer);
		},
	};
};

const defaultNeriEngine = createNeriEngine();

module.exports = {
	createNeriEngine,
	defaultNeriEngine,
};
