'use strict';

// Clean-room MIT implementation of 16 kHz mono resampling and 80-band HTK Log-Mel
// spectrogram matching: SR=16000, HOP=160, N_FFT=512, WIN_LEN=400, MELS=80, fmin=30, fmax=7800.
const SR = 16000;
const HOP = 160;
const N_FFT = 512;
const N_BINS = (N_FFT >> 1) + 1; // 257
const MELS = 80;
const WIN_LEN = 400;
const WIN_PAD = (N_FFT - WIN_LEN) >> 1; // 56
const STFT_PAD = (N_FFT - HOP) >> 1; // 176
const WIN_FRAMES = 2000;
const OUT_FRAMES = 1000;
const FRAME_MS = 20;

let cachedHann = null;
let cachedMelBank = null;
let cachedBitRev = null;
let cachedTwCos = null;
let cachedTwSin = null;

const ensureFftTables = () => {
	if (cachedBitRev) return;
	cachedBitRev = new Uint16Array(N_FFT);
	const bits = 9; // log2(512)
	for (let i = 0; i < N_FFT; i += 1) {
		let r = 0;
		for (let b = 0; b < bits; b += 1) {
			r = (r << 1) | ((i >> b) & 1);
		}
		cachedBitRev[i] = r;
	}
	cachedTwCos = new Float32Array(N_FFT >> 1);
	cachedTwSin = new Float32Array(N_FFT >> 1);
	for (let k = 0; k < (N_FFT >> 1); k += 1) {
		const angle = (-2 * Math.PI * k) / N_FFT;
		cachedTwCos[k] = Math.cos(angle);
		cachedTwSin[k] = Math.sin(angle);
	}
};

const fft512InPlace = (re, im) => {
	ensureFftTables();
	for (let i = 0; i < N_FFT; i += 1) {
		const j = cachedBitRev[i];
		if (j > i) {
			const tr = re[i];
			re[i] = re[j];
			re[j] = tr;
			const ti = im[i];
			im[i] = im[j];
			im[j] = ti;
		}
	}
	for (let size = 2; size <= N_FFT; size <<= 1) {
		const half = size >> 1;
		const step = N_FFT / size;
		for (let i = 0; i < N_FFT; i += size) {
			for (let j = 0; j < half; j += 1) {
				const tw = j * step;
				const wr = cachedTwCos[tw];
				const wi = cachedTwSin[tw];
				const u = i + j;
				const v = u + half;
				const xr = re[v] * wr - im[v] * wi;
				const xi = re[v] * wi + im[v] * wr;
				re[v] = re[u] - xr;
				im[v] = im[u] - xi;
				re[u] += xr;
				im[u] += xi;
			}
		}
	}
};

const ensureHannWindow = () => {
	if (cachedHann) return cachedHann;
	// Periodic Hann window matching torch.hann_window(400)
	cachedHann = new Float32Array(WIN_LEN);
	for (let n = 0; n < WIN_LEN; n += 1) {
		cachedHann[n] = 0.5 * (1 - Math.cos((2 * Math.PI * n) / WIN_LEN));
	}
	return cachedHann;
};

const hzToMel = (f) => 2595 * Math.log10(1 + f / 700);

const ensureMelBank = () => {
	if (cachedMelBank) return cachedMelBank;
	const mMin = hzToMel(30);
	const mMax = hzToMel(7800);
	const edges = new Float64Array(MELS + 2);
	for (let i = 0; i < MELS + 2; i += 1) {
		edges[i] = mMin + ((mMax - mMin) * i) / (MELS + 1);
	}
	const freqs = new Float64Array(N_BINS);
	for (let k = 0; k < N_BINS; k += 1) {
		freqs[k] = hzToMel(((SR / 2) * k) / (N_BINS - 1));
	}
	// Sparse representation for fast matrix multiply
	const bank = new Array(MELS);
	for (let m = 0; m < MELS; m += 1) {
		const left = edges[m];
		const center = edges[m + 1];
		const right = edges[m + 2];
		const upDen = center - left;
		const downDen = right - center;
		const idxs = [];
		const wts = [];
		for (let k = 0; k < N_BINS; k += 1) {
			const fm = freqs[k];
			const up = (fm - left) / upDen;
			const down = (right - fm) / downDen;
			const w = Math.min(up, down);
			if (w > 0) {
				idxs.push(k);
				wts.push(w);
			}
		}
		bank[m] = {
			idxs: Uint16Array.from(idxs),
			wts: Float32Array.from(wts),
		};
	}
	cachedMelBank = bank;
	return bank;
};

const resampleTo16kMono = (pcm, sampleRate, channels = 1) => {
	if (!pcm) return new Float32Array(0);
	const sr = Number(sampleRate) > 0 ? Number(sampleRate) : SR;
	const ch = Math.max(1, Math.floor(Number(channels) || 1));
	let src;
	if (pcm instanceof Int16Array) {
		src = pcm;
	} else if (pcm instanceof Float32Array) {
		src = pcm;
	} else if (pcm instanceof ArrayBuffer) {
		src = new Int16Array(pcm);
	} else if (ArrayBuffer.isView(pcm)) {
		src = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2));
	} else {
		return new Float32Array(0);
	}
	const isI16 = src instanceof Int16Array;
	const scale = isI16 ? 1 / 32768 : 1;
	const nFrames = Math.floor(src.length / ch);
	if (nFrames <= 0) return new Float32Array(0);

	const mono = new Float32Array(nFrames);
	if (ch === 1) {
		for (let i = 0; i < nFrames; i += 1) mono[i] = src[i] * scale;
	} else {
		const inv = scale / ch;
		for (let i = 0; i < nFrames; i += 1) {
			let sum = 0;
			const base = i * ch;
			for (let c = 0; c < ch; c += 1) sum += src[base + c];
			mono[i] = sum * inv;
		}
	}

	if (Math.abs(sr - SR) < 1) return mono;
	const outLen = Math.max(0, Math.round((nFrames * SR) / sr));
	if (outLen === 0) return new Float32Array(0);
	const out = new Float32Array(outLen);
	const ratio = sr / SR;
	const last = nFrames - 1;
	for (let i = 0; i < outLen; i += 1) {
		const pos = i * ratio;
		const i0 = Math.floor(pos);
		const i1 = i0 < last ? i0 + 1 : last;
		const frac = pos - i0;
		out[i] = mono[i0] + (mono[i1] - mono[i0]) * frac;
	}
	return out;
};

const computeLogMelWindow = (pcm16k, offsetSamples = 0, numFrames = WIN_FRAMES) => {
	const frames = Math.max(1, Math.floor(numFrames));
	const out = new Float32Array(MELS * frames);
	const hann = ensureHannWindow();
	const melBank = ensureMelBank();
	const re = new Float32Array(N_FFT);
	const im = new Float32Array(N_FFT);
	const power = new Float32Array(N_BINS);
	const srcLen = pcm16k ? pcm16k.length : 0;

	// Matches: x_pad = pad(x, (176, 336)); torch.stft(x_pad, 512, 160, 400, hann(400), center=False)
	for (let t = 0; t < frames; t += 1) {
		re.fill(0);
		im.fill(0);
		const baseInPadded = t * HOP;
		for (let n = 0; n < WIN_LEN; n += 1) {
			const srcIdx = offsetSamples + baseInPadded + WIN_PAD + n - STFT_PAD;
			if (srcIdx >= 0 && srcIdx < srcLen) {
				re[WIN_PAD + n] = pcm16k[srcIdx] * hann[n];
			}
		}
		fft512InPlace(re, im);
		for (let k = 0; k < N_BINS; k += 1) {
			power[k] = re[k] * re[k] + im[k] * im[k];
		}
		for (let m = 0; m < MELS; m += 1) {
			const band = melBank[m];
			const idxs = band.idxs;
			const wts = band.wts;
			let acc = 0;
			for (let j = 0; j < idxs.length; j += 1) {
				acc += power[idxs[j]] * wts[j];
			}
			const clamped = acc > 1e-6 ? acc : 1e-6;
			out[m * frames + t] = (Math.log(clamped) + 4) * 0.25;
		}
	}
	return out;
};

module.exports = {
	SR,
	HOP,
	N_FFT,
	MELS,
	WIN_LEN,
	WIN_FRAMES,
	OUT_FRAMES,
	FRAME_MS,
	resampleTo16kMono,
	computeLogMelWindow,
};
