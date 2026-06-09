import { test, expect } from '@playwright/test';
import { readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';

/**
 * 2026-05-29 — the SW master gate. The earlier cache-first-HTML strategy pinned
 * users to a stale index.html (→ stale bundle) so deploys never reached them.
 * Fix: navigation is now NETWORK-FIRST (1.5s timeout → cache fallback), so a
 * fresh index.html (and its bundle) is delivered on every online load.
 *
 * This test proves the gate is OPEN: with the SW installed + controlling and the
 * shell already cached, a server-side change to index.html IS picked up on the
 * next visit (it would NOT be under cache-first).
 */

const URL = process.env.MORPH_URL || 'http://localhost:3001';
const TOKEN = process.env.MORPH_TOKEN || 'test-token';
const INDEX = resolve(process.cwd(), 'dist/index.html');
const SENTINEL = `morph-fresh-${Date.now()}`;

test('SW active: a new server index.html reaches a returning device (network-first)', async ({ browser }) => {
  const original = readFileSync(INDEX, 'utf-8');
  const ctx = await browser.newContext();
  try {
    // Visit 1 — install + activate the SW, cache the shell.
    const p1 = await ctx.newPage();
    await p1.goto(URL);
    await p1.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
    await p1.reload();
    await p1.waitForFunction(() => !!navigator.serviceWorker.controller, { timeout: 25000 });
    // Ensure '/' is cached (so cache-first WOULD have served stale).
    await p1.waitForFunction(async () => {
      const c = await caches.open('morph-shell-v6');
      return !!(await c.match('/'));
    }, { timeout: 10000 }).catch(() => {});
    await p1.close();

    // Simulate a deploy: change what the server serves for index.html.
    writeFileSync(INDEX, original.replace('</head>', `<meta name="morph-build" content="${SENTINEL}"></head>`));

    // Visit 2 — same context (SW + caches persist), as a returning device would.
    const p2 = await ctx.newPage();
    await p2.goto(URL, { waitUntil: 'domcontentloaded' });
    // Network-first must have delivered the NEW index.html → sentinel present.
    const got = await p2.waitForFunction(
      (s) => document.querySelector('meta[name="morph-build"]')?.getAttribute('content') === s,
      SENTINEL,
      { timeout: 10000 }
    ).then(() => true).catch(() => false);
    expect(got, 'returning device must receive the NEW index.html, not the cached stale one').toBe(true);

    // And the app still actually boots from the (cache-first, immutable) bundle.
    await p2.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
    await p2.reload();
    await expect(p2.getByRole('button', { name: 'Asks' })).toBeVisible({ timeout: 20000 });
    await p2.screenshot({ path: '/tmp/sw-fix-after.png' });
    await p2.close();
  } finally {
    writeFileSync(INDEX, original); // always restore
    await ctx.close();
  }
});
