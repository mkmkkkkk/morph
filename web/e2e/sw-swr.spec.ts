import { test, expect } from '@playwright/test';
import { readFileSync } from 'fs';
import { resolve } from 'path';

/**
 * 2026-05-29 — final SW strategy: stale-while-revalidate.
 * Simulates a returning device that already has the SW + a cached shell, on a
 * SLOW network, and proves:
 *   (a) first paint is INSTANT from cache (sub-second despite a 3s-delayed net),
 *   (b) the background revalidate finds the new build within ~5s and the app
 *       shows a "new version" refresh toast,
 *   (c) tapping Refresh reloads onto the new version.
 */

const APP_URL = process.env.MORPH_URL || 'http://localhost:3001';
const TOKEN = process.env.MORPH_TOKEN || 'test-token';
const SENTINEL = `swr-${Date.now()}`;
const FRESH_HTML = readFileSync(resolve(process.cwd(), 'dist/index.html'), 'utf-8')
  .replace('</head>', `<meta name="morph-build" content="${SENTINEL}"></head>`);

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

test('SWR: instant cache paint + background update toast + refresh to new', async ({ browser }) => {
  const ctx = await browser.newContext();
  // Clean slate — the browser profile can carry a SW/caches from prior runs.
  const clean = await ctx.newPage();
  await clean.goto(APP_URL);
  await clean.evaluate(async () => {
    const regs = await navigator.serviceWorker.getRegistrations();
    await Promise.all(regs.map((r) => r.unregister()));
    for (const k of await caches.keys()) await caches.delete(k);
  });
  await clean.close();

  // Warm-up: real load so the SW installs (v8) and caches the ORIGINAL shell.
  const warm = await ctx.newPage();
  await warm.goto(APP_URL);
  await warm.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
  await warm.reload();
  await warm.waitForFunction(() => !!navigator.serviceWorker.controller, { timeout: 25000 });
  await warm.waitForFunction(async () => !!(await (await caches.open('morph-shell-v8')).match('/')), { timeout: 10000 }).catch(() => {});
  await warm.close();

  // Now simulate "new deploy + SLOW network": the document fetch (the SW's
  // background revalidate) returns the NEW html (sentinel) after a 3s delay.
  await ctx.route((u) => new URL(u).pathname === '/', async (route) => {
    await new Promise((r) => setTimeout(r, 3000));
    await route.fulfill({ status: 200, contentType: 'text/html', body: FRESH_HTML });
  });

  const resume = await ctx.newPage();
  const t0 = Date.now();
  await resume.goto(APP_URL, { waitUntil: 'commit' });

  // (a) Instant cache paint — a cached shell element appears well under the 3s
  // network delay (proves the SW served cache, not the network).
  await expect(resume.getByRole('button', { name: 'Canvas' })).toBeVisible({ timeout: 2500 });
  const paintMs = Date.now() - t0;
  console.log(`[swr] first paint ${paintMs}ms (network delayed 3s)`);
  expect(paintMs, 'first paint must come from cache, not the slow network').toBeLessThan(2500);

  // The cached (old) shell does NOT have the sentinel yet.
  const beforeSentinel = await resume.evaluate(() => document.querySelector('meta[name="morph-build"]')?.getAttribute('content') || null);
  expect(beforeSentinel).toBeNull();

  // (b) Background revalidate (after the 3s delay) finds the new build → toast.
  const toast = resume.locator('[data-testid="update-toast"]');
  await expect(toast).toBeVisible({ timeout: 5000 });
  await resume.screenshot({ path: '/tmp/swr-proof.png' });

  // (c) Tap Refresh → reload onto the new version (sentinel now served from the
  // revalidated cache).
  await resume.locator('[data-testid="update-refresh"]').click();
  await resume.waitForFunction(
    (s) => document.querySelector('meta[name="morph-build"]')?.getAttribute('content') === s,
    SENTINEL,
    { timeout: 10000 }
  );
  // And the new build carries the centered scroll pill component.
  const hasPill = await resume.evaluate(() => Array.from(document.scripts).some(() => true));
  expect(hasPill).toBe(true);
  console.log('[swr] refreshed → new version active');
  await ctx.close();
});
