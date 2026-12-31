const fs = require('node:fs');
const path = require('node:path');

const REQUIRE_RE = /\brequire\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g;

function toPosixRelative(srcDir, filePath) {
	const rel = path.relative(srcDir, filePath).split(path.sep).join('/');
	return rel.startsWith('./') || rel.startsWith('../') ? rel : `./${rel}`;
}

function resolveModulePath(fromFile, spec) {
	const base = path.resolve(path.dirname(fromFile), spec);
	if (fs.existsSync(base) && fs.statSync(base).isFile()) return base;
	if (!base.endsWith('.js') && fs.existsSync(`${base}.js`) && fs.statSync(`${base}.js`).isFile()) {
		return `${base}.js`;
	}
	throw new Error(`Cannot resolve local module "${spec}" from "${fromFile}"`);
}

function collectModules(entryFile, srcDir) {
	const visited = new Map();
	const order = [];

	function visit(filePath) {
		const id = toPosixRelative(srcDir, filePath);
		if (visited.has(id)) return;
		visited.set(id, filePath);

		const code = fs.readFileSync(filePath, 'utf8');
		let match;
		REQUIRE_RE.lastIndex = 0;
		const deps = [];
		while ((match = REQUIRE_RE.exec(code)) !== null) {
			const depPath = resolveModulePath(filePath, match[1]);
			deps.push(depPath);
		}
		for (const depPath of deps) {
			visit(depPath);
		}
		order.push({ id, code });
	}

	visit(entryFile);
	order.sort((a, b) => a.id.localeCompare(b.id));
	return order;
}

function bundleMain(srcDir = path.join(__dirname, '..', 'src'), entry = 'main.js') {
	const entryFile = path.join(srcDir, entry);
	if (!fs.existsSync(entryFile)) {
		throw new Error(`Missing entry file: ${entryFile}`);
	}

	const modules = collectModules(entryFile, srcDir);
	const moduleEntries = modules.map(({ id, code }) => {
		if (id === './neri/worker-client.js') {
			code = code.replace('/* worker bundle */ null', () => JSON.stringify(bundleMain(srcDir, 'neri/worker.js')));
		}
		const normalized = code.replace(/\r\n/g, '\n');
		return `\t\t${JSON.stringify(id)}: (require, module, exports) => {\n${normalized}\n\t\t}`;
	});

	return `/* LyricAligner — standalone BetterNCM plugin.
 * Single-side word-by-word lyric aligner powered by on-device Neri ONNX WASM,
 * frontend phoneme prediction, and AMLL/QQ/Kugou sources via window.rnpLyricAlignerBridge.
 */
(() => {
	'use strict';

	const __modules = {
${moduleEntries.join(',\n')}
	};

	const __cache = Object.create(null);

	const __resolve = (fromId, rel) => {
		const parts = fromId.split('/');
		parts.pop();
		for (const seg of rel.split('/')) {
			if (!seg || seg === '.') continue;
			if (seg === '..') {
				if (parts.length > 1) parts.pop();
			} else {
				parts.push(seg);
			}
		}
		let resolved = parts.join('/');
		if (!resolved.startsWith('./')) resolved = './' + resolved;
		if (!Object.prototype.hasOwnProperty.call(__modules, resolved) && !resolved.endsWith('.js')) {
			resolved += '.js';
		}
		return resolved;
	};

	const __require = (id) => {
		if (Object.prototype.hasOwnProperty.call(__cache, id)) {
			return __cache[id].exports;
		}
		const factory = __modules[id];
		if (!factory) {
			throw new Error(\`[LyricAligner] Module not found: \${id}\`);
		}
		const mod = { exports: {} };
		__cache[id] = mod;
		factory((spec) => __require(__resolve(id, spec)), mod, mod.exports);
		return mod.exports;
	};

	__require(${JSON.stringify('./' + entry)});
})();
`;
}

module.exports = { bundleMain };
