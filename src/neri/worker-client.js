'use strict';

// Inlined by scripts/bundle.cjs so BetterNCM only needs to load main.js.
const workerCode = /* worker bundle */ null;

const generateNonce = () => {
	if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
		const buf = new Uint8Array(16);
		crypto.getRandomValues(buf);
		return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
	}
	return Array.from({ length: 4 }, () => Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0')).join('');
};

// The orpheus document disallows blob workers. Mount only the plugin's static
// assets on BetterNCM's loopback server and use a nonce-authenticated private channel.
const createHostedWorker = async () => {
	const base = await betterncm.fs.mountDir('plugins_runtime/lyric-aligner');
	const url = new URL(String(base).replace(/\/$/, '') + '/worker-host.html');
	if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname)) {
		throw new Error('BetterNCM 未返回本机插件地址');
	}
	const nonce = generateNonce();
	const frame = document.createElement('iframe');
	frame.hidden = true;
	frame.src = `${url.href}#${nonce}`;
	const { port1, port2 } = new MessageChannel();
	const terminate = () => {
		port1.close();
		frame.remove();
	};
	try {
		await new Promise((resolve, reject) => {
			const timeout = setTimeout(() => finish(new Error('本机 Worker 页面加载超时')), 6000);
			const finish = err => {
				clearTimeout(timeout);
				frame.onload = frame.onerror = port1.onmessage = null;
				document.removeEventListener('securitypolicyviolation', blocked);
				if (err) reject(err);
				else resolve();
			};
			const blocked = event => {
				if (event.blockedURI?.startsWith(url.origin)) finish(new Error('本机页面被拒绝：' + event.violatedDirective));
			};
			document.addEventListener('securitypolicyviolation', blocked);
			frame.onerror = () => finish(new Error('无法打开本机 Worker 页面'));
			frame.onload = () => {
				try {
					frame.contentWindow.postMessage({ nonce }, url.origin, [port2]);
				} catch (err) { finish(err); }
			};
			port1.onmessage = ({ data }) => finish(data.ready ? null : new Error(data.error));
			document.body.appendChild(frame);
		});
		return { port: port1, terminate };
	} catch (err) {
		terminate();
		throw err;
	}
};

const startWorker = async (wasmPaths, modelBytes, pronBytes, onFailure, onWarmup) => {
	if (!workerCode) throw new Error('插件缺少 Worker 脚本');
	if (typeof Worker !== 'function') throw new Error('当前页面不支持 Web Worker');
	let worker, terminate;
	const hosted = typeof location !== 'undefined' && location.protocol === 'orpheus:'
		&& typeof betterncm !== 'undefined' && betterncm?.fs?.mountDir;
	if (hosted) {
		({ port: worker, terminate } = await createHostedWorker());
	} else {
		const script = new Blob([workerCode], { type: 'text/javascript' });
		const url = URL.createObjectURL(script);
		try {
			worker = new Worker(url, { name: 'LyricAligner' });
			terminate = () => worker.terminate();
		} finally {
			URL.revokeObjectURL(url);
		}
	}

	const pending = new Map();
	let sequence = 0;
	let closed = false;
	let initialized = false;
	const dispose = (error = new Error('Alignment worker stopped')) => {
		if (closed) return;
		closed = true;
		terminate();
		for (const request of pending.values()) request.finish(error);
	};
	const fail = error => {
		if (closed) return;
		dispose(error);
		if (initialized) onFailure?.(error);
	};
	worker.onerror = event => fail(new Error(`Worker 脚本加载失败 (行 ${event.lineno || 0}) ${event.message || ''}`));
	worker.onmessageerror = () => fail(new Error('Worker 消息解析失败'));
	worker.onmessage = ({ data: { id, result, error, fatal, progress } }) => {
		if (fatal) return fail(new Error(fatal));
		const request = pending.get(id);
		if (!request) return;
		if (progress) {
			request.onProgress?.(progress);
			return;
		}
		request.finish(error ? new Error(error) : null, result);
	};

	const call = (method, { signal, onProgress, ...args }, transfer = []) => new Promise((resolve, reject) => {
		if (closed) return reject(new Error('Alignment worker stopped'));
		if (signal?.aborted) return resolve(method === 'decodeCache' ? null : new Map());
		const id = ++sequence;
		const cancel = () => {
			finish(null, method === 'decodeCache' ? null : new Map());
			worker.postMessage({ id, method: 'cancel' });
		};
		const finish = (err, result) => {
			pending.delete(id);
			signal?.removeEventListener?.('abort', cancel);
			if (err) reject(err);
			else resolve(result);
		};
		pending.set(id, { finish, onProgress });
		signal?.addEventListener?.('abort', cancel, { once: true });
		try {
			worker.postMessage({ id, method, args, transfer }, transfer);
		} catch (err) {
			finish(err);
		}
	});

	const timeout = setTimeout(() => dispose(new Error('Alignment worker startup timeout')), 30000);
	try {
		const { warmupMs } = await call('init', { wasmPaths, modelBytes, pronBytes, onProgress: onWarmup });
		initialized = true;
		return { warmupMs, host: hosted ? 'localhost' : 'direct', call, dispose, isReady: () => !closed };
	} catch (err) {
		dispose();
		throw err;
	} finally {
		clearTimeout(timeout);
	}
};

module.exports = { startWorker };
