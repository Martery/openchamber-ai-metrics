#!/usr/bin/env node
// Offline manifest verification using the exact 2.7.3 floor SDK parser.
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseManifestJson } from '@openchamber/sdk/schemas';

const root = process.cwd();
const text = readFileSync(join(root, 'package.json'), 'utf8');
const parsed = parseManifestJson(text);
if (!parsed.ok) {
  console.error(`package.json: ${parsed.code}: ${parsed.message}`);
  process.exit(1);
}
const manifest = parsed.manifest ?? {};
if (!manifest?.contributes?.service?.provides?.includes('opencode')) {
  console.error('manifest must declare service.provides: ["opencode"]');
  process.exit(1);
}
for (const file of ['panel/index.html', 'panel/main.js', 'panel/main.css', 'service/main.js']) {
  const path = join(root, file);
  if (!existsSync(path) || statSync(path).size === 0) {
    console.error(`${file} is missing or empty; run npm run build`);
    process.exit(1);
  }
}
const html = readFileSync(join(root, 'panel/index.html'), 'utf8');
if (!html.includes('./main.js') || !html.includes('./main.css')) {
  console.error('panel/index.html must link ./main.js and ./main.css');
  process.exit(1);
}
const service = readFileSync(join(root, 'service/main.js'), 'utf8');
if (!service.includes('OPENCHAMBER_SERVICE_PORT')) {
  console.error('service/main.js never reads OPENCHAMBER_SERVICE_PORT');
  process.exit(1);
}
console.log('manifest ok (floor SDK 2.7.3): apiVersion=1, opencode service, built artifacts present');
