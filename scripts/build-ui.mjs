// Builds both Custom UI surfaces into the folders manifest.yml points at.
//
//   static/<surface>/src/app.js     -> static/<surface>/dist/app.js   (esbuild bundle, IIFE, minified)
//   static/<surface>/src/index.html -> static/<surface>/dist/index.html (copied as-is)
//   static/shared/base.css + static/<surface>/src/styles.css -> static/<surface>/dist/styles.css
//
// Everything is bundled locally, so the deployed app loads no external
// scripts, styles or fonts (Forge Custom UI CSP and Runs on Atlassian).
//
// Usage: npm run build:ui

import { build } from 'esbuild';
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SURFACES = ['issue-panel', 'dashboard'];
const SHARED_CSS = path.join(ROOT, 'static', 'shared', 'base.css');

const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;

async function buildSurface(surface) {
  const src = path.join(ROOT, 'static', surface, 'src');
  const dist = path.join(ROOT, 'static', surface, 'dist');

  // dist/ only ever contains build output, so it is safe to recreate.
  await rm(dist, { recursive: true, force: true });
  await mkdir(dist, { recursive: true });

  await build({
    entryPoints: [path.join(src, 'app.js')],
    outfile: path.join(dist, 'app.js'),
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    minify: true,
    legalComments: 'none',
    logLevel: 'warning',
  });

  await copyFile(path.join(src, 'index.html'), path.join(dist, 'index.html'));
  const css = `${await readFile(SHARED_CSS, 'utf8')}\n${await readFile(path.join(src, 'styles.css'), 'utf8')}`;
  await writeFile(path.join(dist, 'styles.css'), css);

  const sizes = {};
  for (const file of ['index.html', 'app.js', 'styles.css']) sizes[file] = (await stat(path.join(dist, file))).size;
  return sizes;
}

for (const surface of SURFACES) {
  const sizes = await buildSurface(surface);
  console.log(`static/${surface}/dist`);
  for (const [file, size] of Object.entries(sizes)) console.log(`  ${file.padEnd(11)} ${kb(size).padStart(9)}`);
}
console.log('UI build complete.');
