'use strict';

const { defaultNeriEngine: engine } = require('./engine');
const { decodeUcBuffer } = require('./audio');
const { createRunner } = require('./runner');

const active = new Map();
self.onmessage = async ({ data: { id, method, args } }) => {
	if (method === 'cancel') {
		active.get(id)?.abort();
		return;
	}
	const controller = new AbortController();
	active.set(id, controller);
	try {
		let result;
		const onProgress = progress => self.postMessage({ id, progress });
		if (method === 'init') {
			const { modelBytes, pronBytes, wasmBlob } = args;
			let { wasmPaths } = args;
			const ort = self.ort;
			const localUrl = wasmBlob ? URL.createObjectURL(wasmBlob) : null;
			try {
				if (localUrl) wasmPaths = { 'ort-wasm-simd.wasm': localUrl, 'ort-wasm.wasm': localUrl };
				Object.assign(ort.env.wasm, { numThreads: 1, simd: true, wasmPaths });
				engine.configure({ runMel: await createRunner(ort, modelBytes), pronBuffer: pronBytes });
				onProgress({ stage: 'warmup' });
				const start = Date.now();
				await engine.warmup();
				result = { warmupMs: Date.now() - start };
			} finally {
				if (localUrl) URL.revokeObjectURL(localUrl);
			}
		} else if (method === 'decodeCache') {
			result = decodeUcBuffer(args.buffer, true);
			self.postMessage({ id, result, transfer: [result] }, [result]);
			return;
		} else {
			result = await engine[method]({ ...args, signal: controller.signal, onProgress });
		}
		self.postMessage({ id, result });
	} catch (err) {
		self.postMessage({ id, error: String(err?.message || err) });
	} finally {
		active.delete(id);
	}
};
