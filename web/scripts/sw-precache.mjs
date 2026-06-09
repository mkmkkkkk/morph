/**
 * sw-precache.mjs — post-build: inject the current build's hashed asset
 * filenames into dist/sw.js so the freshly-activated service worker precaches
 * the exact JS/CSS bundle on install (instant resume, no cold re-download).
 *
 * Reads dist/index.html, extracts every /assets/*.js and /assets/*.css URL,
 * and replaces the PRECACHE_ASSETS marker in dist/sw.js with the resolved list.
 * Idempotent against the source marker; safe to run once per build.
 *
 * Run by `npm run build` between `vite build` and `cf-purge`.
 */
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(__dirname, '../dist');
const INDEX = resolve(DIST, 'index.html');
const SW = resolve(DIST, 'sw.js');

if (!existsSync(INDEX) || !existsSync(SW)) {
  console.error('[sw-precache] dist/index.html or dist/sw.js missing — run vite build first');
  process.exit(1);
}

const html = readFileSync(INDEX, 'utf-8');
const assets = [...html.matchAll(/\/assets\/[A-Za-z0-9_.-]+\.(?:js|css)/g)].map((m) => m[0]);
const unique = [...new Set(assets)];

if (unique.length === 0) {
  console.warn('[sw-precache] no /assets/*.{js,css} found in index.html — nothing to precache');
}

const sw = readFileSync(SW, 'utf-8');
const marker = /const PRECACHE_ASSETS = \[[^\]]*\];/;
if (!marker.test(sw)) {
  console.error('[sw-precache] PRECACHE_ASSETS marker not found in dist/sw.js');
  process.exit(1);
}
const injected = sw.replace(
  marker,
  `const PRECACHE_ASSETS = ${JSON.stringify(unique)};`
);
writeFileSync(SW, injected);
console.log(`[sw-precache] injected ${unique.length} asset(s) into dist/sw.js:`, unique.join(', '));
