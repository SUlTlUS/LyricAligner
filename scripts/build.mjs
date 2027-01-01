import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { bundleMain } = require('./bundle.cjs');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.join(root, 'src');
const dist = path.join(root, 'dist');
const vendorFiles = ['vendor/ort.min.js', 'vendor/ort-wasm-simd.wasm'];
const files = ['manifest.json', 'main.js', 'preview.webp', 'worker-host.html', 'worker.js', ...vendorFiles];
const topLevelKeep = new Set(['manifest.json', 'main.js', 'preview.webp', 'worker-host.html', 'worker.js', 'vendor']);

function collectJsFiles(dir) {
  const result = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'vendor') continue;
      result.push(...collectJsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      result.push(full);
    }
  }
  result.sort();
  return result;
}

for (const jsFile of collectJsFiles(srcDir)) {
  execFileSync(process.execPath, ['--check', jsFile], { stdio: 'inherit' });
}

fs.mkdirSync(dist, { recursive: true });
for (const entry of fs.readdirSync(dist)) {
  if (!topLevelKeep.has(entry)) {
    fs.rmSync(path.join(dist, entry), { recursive: true, force: true });
  }
}

const outMain = path.join(dist, 'main.js');
fs.writeFileSync(outMain, bundleMain(srcDir), 'utf8');
execFileSync(process.execPath, ['--check', outMain], { stdio: 'inherit' });

const outWorker = path.join(dist, 'worker.js');
fs.writeFileSync(outWorker, bundleMain(srcDir, 'neri/worker.js'), 'utf8');
execFileSync(process.execPath, ['--check', outWorker], { stdio: 'inherit' });

for (const name of ['manifest.json', 'preview.webp', 'worker-host.html', ...vendorFiles]) {
  const src = path.join(srcDir, name);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required source file: src/${name}`);
  }
  const dest = path.join(dist, name);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}
console.log(`Built dist/ with: ${files.join(', ')}`);

const manifest = JSON.parse(fs.readFileSync(path.join(dist, 'manifest.json'), 'utf8'));
const pkgName = `${manifest.name || 'LyricAligner'}-${manifest.version}.plugin`;
const pkgPath = path.join(root, pkgName);
for (const entry of fs.readdirSync(root)) {
  if (entry.startsWith(`${manifest.name || 'LyricAligner'}-`) && entry.endsWith('.plugin')) {
    fs.rmSync(path.join(root, entry), { force: true });
  }
}

try {
  if (process.platform === 'win32') {
    const fileList = files.map((n) => `'${n}'`).join(',');
    const ps = `Add-Type -AssemblyName System.IO.Compression; Add-Type -AssemblyName System.IO.Compression.FileSystem; $z = [System.IO.Compression.ZipFile]::Open('${pkgPath.replace(/'/g, "''")}', [System.IO.Compression.ZipArchiveMode]::Create); try { foreach ($n in @(${fileList})) { $full = Join-Path '${dist.replace(/'/g, "''")}' ($n -replace '/','\\'); [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($z, $full, $n) } } finally { $z.Dispose() }`;
    execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { stdio: 'inherit' });
  } else {
    execFileSync('zip', ['-9', pkgPath, ...files], { cwd: dist, stdio: 'inherit' });
  }
  console.log(`Packaged ${pkgName} at repo root`);
} catch (err) {
  console.warn(`Skipped .plugin packaging: ${err.message}`);
}
