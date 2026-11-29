#!/usr/bin/env node
// Deterministic, offline build for the host-managed extension artifacts.
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const serviceTarget = 'node24'; // from Stage 0 S-02/S-09: host Node v24.22.1

await build({
  entryPoints: [join(root, 'src/panel/main.ts')],
  bundle: true,
  format: 'iife',
  target: 'es2022',
  minify: true,
  outfile: join(root, 'panel/main.js'),
  logLevel: 'warning'
});

await build({
  entryPoints: [join(root, 'src/service/main.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: serviceTarget,
  outfile: join(root, 'service/main.js'),
  logLevel: 'warning'
});

copyFileSync(join(root, 'src/panel/styles.css'), join(root, 'panel/main.css'));

const dist = join(root, 'dist/extension');
mkdirSync(join(dist, 'panel'), { recursive: true });
mkdirSync(join(dist, 'service'), { recursive: true });
copyFileSync(join(root, 'panel/index.html'), join(dist, 'panel/index.html'));
copyFileSync(join(root, 'panel/main.js'), join(dist, 'panel/main.js'));
copyFileSync(join(root, 'panel/main.css'), join(dist, 'panel/main.css'));
copyFileSync(join(root, 'service/main.js'), join(dist, 'service/main.js'));
copyFileSync(join(root, 'package.json'), join(dist, 'package.json'));

const html = readFileSync(join(dist, 'panel/index.html'), 'utf8');
if (!html.includes('./main.js') || !html.includes('./main.css')) {
  throw new Error('panel/index.html must link ./main.js and ./main.css');
}
console.log('build ok: panel/main.js, panel/main.css, service/main.js, dist/extension');
