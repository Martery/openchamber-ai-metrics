#!/usr/bin/env node
// Stage 6 packaging check: the folder-installable artifact mirrors the built
// root artifacts byte-for-byte and contains no TypeScript sources.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = process.cwd();
const dist = join(root, 'dist', 'extension');
const pairs = [
  ['panel/index.html', 'panel/index.html'],
  ['panel/main.js', 'panel/main.js'],
  ['panel/main.css', 'panel/main.css'],
  ['service/main.js', 'service/main.js']
];

function walk(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(full));
    else found.push(relative(dist, full).replace(/\\/g, '/'));
  }
  return found;
}

if (!existsSync(dist) || !statSync(dist).isDirectory()) {
  console.error('dist/extension is missing; run npm run build');
  process.exit(1);
}
for (const [source, artifact] of pairs) {
  const a = readFileSync(join(root, source));
  const bPath = join(dist, artifact);
  if (!existsSync(bPath)) { console.error(`${artifact} missing from dist/extension`); process.exit(1); }
  const b = readFileSync(bPath);
  if (!a.equals(b)) { console.error(`${artifact} differs from built ${source}`); process.exit(1); }
}
const files = walk(dist);
const unexpected = files.filter((file) => file.endsWith('.ts') || file.endsWith('.map'));
if (unexpected.length) { console.error(`unexpected source artifacts: ${unexpected.join(', ')}`); process.exit(1); }
console.log(`artifacts ok: ${files.length} files in dist/extension, built JS/CSS/HTML mirrored byte-for-byte, no TS sources`);
