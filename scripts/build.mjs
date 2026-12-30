import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const files = ['manifest.json', 'main.js', 'preview.webp', 'LICENSE'];

execFileSync(process.execPath, ['--check', path.join(root, 'main.js')], { stdio: 'inherit' });

fs.mkdirSync(dist, { recursive: true });
for (const entry of fs.readdirSync(dist)) {
  if (!files.includes(entry)) {
    fs.rmSync(path.join(dist, entry), { recursive: true, force: true });
  }
}
for (const name of files) {
  const src = path.join(root, name);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required file: ${name}`);
  }
  fs.copyFileSync(src, path.join(dist, name));
}
console.log(`Built dist/ with: ${files.join(', ')}`);
