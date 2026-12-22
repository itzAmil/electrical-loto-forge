// Checks the built Custom UI output (run `npm run build:ui` first).
//
// Verifies each surface's dist/ folder has its three files, and that the HTML
// stays within the Forge Custom UI content security policy: no external
// resources, no inline scripts, styles or event handlers. Also checks the UI
// sources never use innerHTML.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SURFACES = ['issue-panel', 'dashboard'];
const read = (...parts) => readFileSync(path.join(ROOT, ...parts), 'utf8');

for (const surface of SURFACES) {
  describe(`static/${surface}/dist`, () => {
    const dist = path.join(ROOT, 'static', surface, 'dist');

    test('contains index.html, app.js and styles.css', () => {
      for (const file of ['index.html', 'app.js', 'styles.css']) {
        assert.ok(existsSync(path.join(dist, file)), `${file} missing; run npm run build:ui`);
      }
    });

    test('HTML loads only local resources', () => {
      const html = read('static', surface, 'dist', 'index.html');
      assert.doesNotMatch(html, /<script[^>]+src=["']?\s*(https?:)?\/\//i, 'external script');
      assert.doesNotMatch(html, /<link[^>]+href=["']?\s*(https?:)?\/\//i, 'external stylesheet or font');
      assert.doesNotMatch(html, /<(img|iframe|source|video|audio)[^>]+src=["']?\s*(https?:)?\/\//i, 'external media');
      assert.doesNotMatch(html, /https?:\/\//i, 'no absolute URLs at all');
      assert.match(html, /<script src="\.\/app\.js"><\/script>/);
      assert.match(html, /<link rel="stylesheet" href="\.\/styles\.css" \/>/);
    });

    test('HTML has no inline scripts, styles or event handlers', () => {
      const html = read('static', surface, 'dist', 'index.html');
      assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'inline event handler (onclick=, onchange=, onsubmit=, ...)');
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, 'inline <script> block');
      assert.doesNotMatch(html, /<style[\s>]/i, 'inline <style> block');
      assert.doesNotMatch(html, /\sstyle\s*=/i, 'inline style attribute');
    });

    test('CSS loads nothing external', () => {
      const css = read('static', surface, 'dist', 'styles.css');
      assert.doesNotMatch(css, /@import/i);
      assert.doesNotMatch(css, /url\(\s*["']?\s*(https?:)?\/\//i);
    });
  });
}

describe('UI sources', () => {
  const files = [
    ...SURFACES.map((s) => path.join('static', s, 'src', 'app.js')),
    ...readdirSync(path.join(ROOT, 'static', 'shared'))
      .filter((f) => f.endsWith('.js'))
      .map((f) => path.join('static', 'shared', f)),
  ];

  test('never assign innerHTML, outerHTML or insertAdjacentHTML', () => {
    for (const file of files) {
      const source = read(file);
      assert.doesNotMatch(source, /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write/, file);
    }
  });

  test('call only resolvers that exist', async () => {
    const { createResolverHandlers } = await import('../src/resolvers/index.js');
    const defined = new Set(Object.keys(createResolverHandlers({ getStore: () => null })));
    for (const file of files) {
      for (const [, name] of read(file).matchAll(/(?:callResolver|runAction)\(\s*(?:'[^']*',\s*)?'([A-Za-z]+)'/g)) {
        assert.ok(defined.has(name), `${file} calls unknown resolver ${name}`);
      }
    }
  });
});
