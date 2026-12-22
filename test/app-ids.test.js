// Tests for the app.id swap script and the committed manifest/app-ids.json pairing.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describeAppId, readAppId, swapAppId } from '../scripts/use-app-id.mjs';

const manifest = readFileSync(new URL('../manifest.yml', import.meta.url), 'utf8');
const ids = JSON.parse(readFileSync(new URL('../app-ids.json', import.meta.url), 'utf8'));
const OTHER = 'ari:cloud:ecosystem::app/11111111-2222-4333-8444-555555555555';

describe('app id swap', () => {
  test('the committed manifest uses the primary app ID', () => {
    assert.equal(readAppId(manifest), ids.primary);
    assert.equal(describeAppId(readAppId(manifest), ids), 'primary');
  });

  test('swapAppId changes only the app id line', () => {
    const swapped = swapAppId(manifest, OTHER);
    assert.equal(readAppId(swapped), OTHER);
    assert.equal(swapped.replace(OTHER, ids.primary), manifest, 'everything else is identical');
    assert.equal(swapAppId(swapped, ids.primary), manifest, 'swapping back restores the original text');
  });

  test('rejects malformed IDs and manifests without an app id', () => {
    assert.throws(() => swapAppId(manifest, 'not-an-ari'), /valid Forge app ARI/);
    assert.throws(() => swapAppId(manifest, null), /valid Forge app ARI/);
    assert.throws(() => swapAppId('app:\n  runtime:\n    name: nodejs24.x\n', OTHER), /no "  id:/);
  });

  test('app-ids.json is well formed; a marketplace ID, if set, differs from primary', () => {
    assert.match(ids.primary, /^ari:cloud:ecosystem::app\/[0-9a-f-]{36}$/);
    if (ids.marketplace) {
      assert.match(ids.marketplace, /^ari:cloud:ecosystem::app\/[0-9a-f-]{36}$/);
      assert.notEqual(ids.marketplace, ids.primary);
    }
  });
});
