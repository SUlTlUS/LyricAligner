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
			const { modelBytes, pronBytes } = args;
			let { wasmPaths } = args;
			if (typeof self.ort === 'undefined' && typeof importScripts === 'function') {
				importScripts('./vendor/ort.min.js');
			}
			const ort = self.ort;
			if (!ort?.InferenceSession) {
				throw new Error('缺少内置 onnxruntime-web 运行时');
			}
			if (!wasmPaths && typeof self.location?.href === 'string' && /^https?:/i.test(self.location.href)) {
				const simdUrl = new URL('./vendor/ort-wasm-simd.wasm', self.location.href).href;
				wasmPaths = { 'ort-wasm-simd.wasm': simdUrl, 'ort-wasm.wasm': simdUrl };
			}
			Object.assign(ort.env.wasm, { numThreads: 1, simd: true, wasmPaths });
			engine.configure({ runMel: await createRunner(ort, modelBytes), pronBuffer: pronBytes });
			onProgress({ stage: 'warmup' });
			const start = Date.now();
			await engine.warmup();
			result = { warmupMs: Date.now() - start };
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
