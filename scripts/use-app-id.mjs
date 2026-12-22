// Switches the app.id in manifest.yml between the two Forge apps built from this source.
//
//   primary      development, demo and judging app (the committed default)
//   marketplace  the app submitted for the Atlassian Marketplace listing
//
// Usage:
//   npm run app:status        show which app manifest.yml currently points at
//   npm run app:marketplace   point manifest.yml at the Marketplace app
//   npm run app:primary       point manifest.yml back at the primary app
//
// Only the `id:` line under `app:` changes; nothing else in the manifest is touched.
// IDs live in app-ids.json. Always switch back to `primary` before committing.

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const MANIFEST = path.join(ROOT, 'manifest.yml');
const IDS_FILE = path.join(ROOT, 'app-ids.json');

/** Matches the single `  id: ari:cloud:ecosystem::app/<uuid>` line under `app:`. */
const APP_ID_LINE = /^(  id: )(ari:cloud:ecosystem::app\/[0-9a-f-]{36})(?=[ \t]*\r?$)/m;
const ARI_PATTERN = /^ari:cloud:ecosystem::app\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Returns the app ID found in manifest text, or null. */
export function readAppId(manifestText) {
  return manifestText.match(APP_ID_LINE)?.[2] ?? null;
}

/** Returns manifest text with its app ID replaced. Throws if the ID or the manifest line is invalid. */
export function swapAppId(manifestText, newAri) {
  if (!ARI_PATTERN.test(newAri ?? '')) throw new Error(`Not a valid Forge app ARI: ${newAri}`);
  if (!APP_ID_LINE.test(manifestText)) throw new Error('manifest.yml has no "  id: ari:cloud:ecosystem::app/<uuid>" line under app:');
  return manifestText.replace(APP_ID_LINE, `$1${newAri}`);
}

/** Names the app an ID belongs to, given the app-ids.json contents. */
export function describeAppId(ari, ids) {
  if (ari === ids.primary) return 'primary';
  if (ids.marketplace && ari === ids.marketplace) return 'marketplace';
  return 'unknown';
}

async function main(command) {
  const ids = JSON.parse(await readFile(IDS_FILE, 'utf8'));
  const manifest = await readFile(MANIFEST, 'utf8');
  const current = readAppId(manifest);

  if (command === 'status' || !command) {
    console.log(`manifest.yml app.id: ${current}`);
    console.log(`Active app: ${describeAppId(current, ids)}`);
    console.log(`marketplace app registered: ${ids.marketplace ? 'yes' : 'no (run forge register, then set it in app-ids.json)'}`);
    return;
  }
  if (command !== 'primary' && command !== 'marketplace') {
    throw new Error(`Unknown target "${command}". Use primary, marketplace or status.`);
  }
  const target = ids[command];
  if (!target) {
    throw new Error(`No ${command} app ID in app-ids.json yet. Register the app with forge register, then add its ID.`);
  }
  if (target === current) {
    console.log(`manifest.yml already uses the ${command} app (${target}).`);
    return;
  }
  await writeFile(MANIFEST, swapAppId(manifest, target));
  console.log(`manifest.yml now uses the ${command} app: ${target}`);
  if (command !== 'primary') console.log('Remember to run "npm run app:primary" before committing.');
}

// Run only when executed directly, not when imported by tests.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv[2]).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
