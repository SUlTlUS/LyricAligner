'use strict';

// Clean-room MIT CTC Viterbi forced aligner for 50 fps [T, 128] outputs
// (columns 0..126 are IPA logits with blank=0, column 127 is voicing log-odds).
const DEFAULT_NUM_CLASSES = 127;
const DEFAULT_STRIDE = 128;
const DEFAULT_FRAME_MS = 20;
const NEG_INF = -1e30;

const logSoftmaxFrames = (rawOut, frameCount, numClasses = DEFAULT_NUM_CLASSES, stride = DEFAULT_STRIDE) => {
	const T = Math.max(0, Math.floor(frameCount));
	const out = new Float32Array(T * numClasses);
	for (let t = 0; t < T; t += 1) {
		const srcBase = t * stride;
		const dstBase = t * numClasses;
		let maxVal = -Infinity;
		for (let c = 0; c < numClasses; c += 1) {
			const v = rawOut[srcBase + c];
			if (v > maxVal) maxVal = v;
		}
		let sumExp = 0;
		for (let c = 0; c < numClasses; c += 1) {
			sumExp += Math.exp(rawOut[srcBase + c] - maxVal);
		}
		const logZ = maxVal + Math.log(sumExp > 0 ? sumExp : 1);
		for (let c = 0; c < numClasses; c += 1) {
			out[dstBase + c] = rawOut[srcBase + c] - logZ;
		}
	}
	return out;
};

const ctcForceAlign = (
	rawOut,
	units,
	{
		lineStartMs = 0,
		frameCount,
		frameMs = DEFAULT_FRAME_MS,
		numClasses = DEFAULT_NUM_CLASSES,
		stride = DEFAULT_STRIDE,
		hasVoicingCol = true,
	} = {},
) => {
	if (!rawOut || !Array.isArray(units) || units.length === 0) return [];
	const maxFrames = Math.floor(rawOut.length / stride);
	const T = Math.min(maxFrames, frameCount > 0 ? Math.floor(frameCount) : maxFrames);
	if (T <= 0) return [];

	const activeUnits = units.filter((u) => u && Array.isArray(u.phones) && u.phones.length > 0);
	if (activeUnits.length === 0) return [];

	// Build CTC state sequence: [blank, p0, blank, p1, blank, ...]
	const states = [0];
	const stateUnit = [-1];
	for (let u = 0; u < activeUnits.length; u += 1) {
		const phones = activeUnits[u].phones;
		for (let p = 0; p < phones.length; p += 1) {
			const id = phones[p];
			if (id <= 0 || id >= numClasses) continue;
			states.push(id);
			stateUnit.push(u);
			states.push(0);
			stateUnit.push(-1);
		}
	}
	const S = states.length;
	if (S <= 1) return [];

	// If audio is shorter than minimum required CTC frames, return empty
	let minRequired = 0;
	for (let s = 1; s < S; s += 2) {
		minRequired += 1;
		if (s + 2 < S && states[s] === states[s + 2]) minRequired += 1;
	}
	if (T < minRequired) return [];

	const logProbs = logSoftmaxFrames(rawOut, T, numClasses, stride);
	const backptr = new Uint8Array(T * S);
	let prevDp = new Float32Array(S);
	let currDp = new Float32Array(S);
	prevDp.fill(NEG_INF);
	prevDp[0] = logProbs[states[0]];
	if (S > 1) prevDp[1] = logProbs[states[1]];

	for (let t = 1; t < T; t += 1) {
		const lpBase = t * numClasses;
		const bpBase = t * S;
		currDp.fill(NEG_INF);

		for (let s = 0; s < S; s += 1) {
			let best = prevDp[s];
			let choice = 0; // stay
			if (s > 0 && prevDp[s - 1] > best) {
				best = prevDp[s - 1];
				choice = 1; // from s-1
			}
			if (s > 1 && states[s] !== 0 && states[s] !== states[s - 2] && prevDp[s - 2] > best) {
				best = prevDp[s - 2];
				choice = 2; // skip blank
			}
			if (best > NEG_INF * 0.5) {
				currDp[s] = best + logProbs[lpBase + states[s]];
				backptr[bpBase + s] = choice;
			}
		}

		const swap = prevDp;
		prevDp = currDp;
		currDp = swap;
	}

	let endState = S - 1;
	if (S > 1 && prevDp[S - 2] > prevDp[S - 1]) {
		endState = S - 2;
	}
	if (prevDp[endState] <= NEG_INF * 0.5) return [];

	const path = new Int32Array(T);
	let cur = endState;
	for (let t = T - 1; t >= 0; t -= 1) {
		path[t] = cur;
		if (t > 0) {
			cur -= backptr[t * S + cur];
		}
	}

	// Collect first/last frame per active unit
	const unitStart = new Int32Array(activeUnits.length).fill(-1);
	const unitEnd = new Int32Array(activeUnits.length).fill(-1);
	for (let t = 0; t < T; t += 1) {
		const u = stateUnit[path[t]];
		if (u >= 0) {
			if (unitStart[u] < 0) unitStart[u] = t;
			unitEnd[u] = t;
		}
	}

	// Voicing-guided trim for final unit trailing silence
	if (hasVoicingCol && stride > numClasses) {
		const lastIdx = activeUnits.length - 1;
		if (unitStart[lastIdx] >= 0) {
			let f1 = unitEnd[lastIdx];
			while (f1 > unitStart[lastIdx] && rawOut[f1 * stride + numClasses] < 0) {
				f1 -= 1;
			}
			unitEnd[lastIdx] = f1;
		}
	}

	const maxMs = lineStartMs + T * frameMs;
	const spans = [];
	let prevEndMs = lineStartMs;
	for (let u = 0; u < activeUnits.length; u += 1) {
		if (unitStart[u] < 0) continue;
		const f0 = unitStart[u];
		const f1 = Math.max(f0, unitEnd[u]);
		let sMs = Math.round(lineStartMs + f0 * frameMs);
		let eMs = Math.round(lineStartMs + (f1 + 1) * frameMs);
		if (sMs < prevEndMs) sMs = prevEndMs;
		if (eMs < sMs + frameMs) eMs = Math.min(maxMs, sMs + frameMs);
		if (eMs <= sMs) eMs = sMs + 1;
		prevEndMs = eMs;
		spans.push({
			start_char: activeUnits[u].start_char,
			end_char: activeUnits[u].end_char,
			start_ms: sMs,
			end_ms: eMs,
		});
	}

	// Gentle bridging: extend each non-final unit's end toward next start only when gap is small (<= 160ms)
	for (let i = 0; i < spans.length - 1; i += 1) {
		const gap = spans[i + 1].start_ms - spans[i].end_ms;
		if (gap > 0 && gap <= 160) {
			spans[i].end_ms = spans[i + 1].start_ms;
		}
	}

	return spans;
};

module.exports = {
	DEFAULT_NUM_CLASSES,
	DEFAULT_STRIDE,
	DEFAULT_FRAME_MS,
	logSoftmaxFrames,
	ctcForceAlign,
};
