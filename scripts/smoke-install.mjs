#!/usr/bin/env node
// Structural folder-install smoke: verifies the shippable layout and manifest.
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseManifestJson } from '@openchamber/sdk/schemas';

const dist = join(process.cwd(), 'dist/extension');
const required = [
  'package.json',
  'panel/index.html', 'panel/main.js', 'panel/main.css',
  'service/main.js'
];
for (const file of required) {
  const path = join(dist, file);
  if (!existsSync(path) || statSync(path).size === 0) {
    console.error(`install folder missing/empty: ${file} (run npm run build)`);
    process.exit(1);
  }
}
const manifest = JSON.parse(readFileSync(join(dist, 'package.json'), 'utf8'));
const parsed = parseManifestJson(JSON.stringify(manifest));
if (!parsed.ok) {
  console.error(`install manifest invalid: ${parsed.code}: ${parsed.message}`);
  process.exit(1);
}
const html = readFileSync(join(dist, 'panel/index.html'), 'utf8');
if (!/<script[^>]+src="\.\/main\.js"/.test(html) || !/<link[^>]+href="\.\/main\.css"/.test(html)) {
  console.error('install panel HTML must link ./main.js and ./main.css');
  process.exit(1);
}
console.log('install smoke ok: dist/extension is a folder-installable package');
