import { test, expect } from '@playwright/test';

/**
 * 2026-05-29 — PWA fast resume. Returning to a backgrounded/evicted PWA must
 * show last content in <1s, not cold re-download the 15s bundle + refetch all.
 *
 * Verifies:
 *  - SW precaches the hashed JS bundle (cache-first) → resume loads from cache.
 *  - asks/drafts + active tab persisted to localStorage → cached data + tab
 *    render INSTANTLY on remount, even with the backend unreachable (SWR).
 *
 * The "resume" is modeled as a second page in the same context (SW + caches +
 * localStorage persist) with /v1/* aborted to simulate an unreachable backend.
 */

const URL = process.env.MORPH_URL || 'http://localhost:3001';
const TOKEN = process.env.MORPH_TOKEN || 'test-token';

const DRAFT = { id: 'pwa_d1', channel: 'x', title: 'Cached draft survives resume', body: 'hello', submitted_at: '2026-05-29', tags: [] };

test('SW precaches the bundle on install', async ({ page }) => {
  await page.goto(URL);
  await page.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
  await page.reload();
  // Wait until the SW controls the page AND the hashed JS bundle is in a cache.
  const cached = await page.waitForFunction(async () => {
    if (!navigator.serviceWorker.controller) return false;
    const keys = await caches.keys();
    for (const k of keys) {
      const reqs = await (await caches.open(k)).keys();
      if (reqs.some((r) => /\/assets\/index-.*\.js$/.test(r.url))) return true;
    }
    return false;
  }, { timeout: 25000 }).then(() => true).catch(() => false);
  expect(cached, 'hashed JS bundle must be cached by the SW').toBe(true);
});

test('resume renders cached drafts + restored tab with backend unreachable', async ({ browser }) => {
  const ctx = await browser.newContext();
  const warm = await ctx.newPage();
  await ctx.route('**/v1/drafts', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ drafts: [DRAFT] }) }));
  await ctx.route('**/v1/schedule', (r) => r.fulfill({ contentType: 'application/json', body: '{"scheduled":[]}' }));
  await ctx.route('**/v1/posted', (r) => r.fulfill({ contentType: 'application/json', body: '{"posted":[]}' }));
  await ctx.route('**/v1/asks', (r) => r.fulfill({ contentType: 'application/json', body: '{"asks":[]}' }));

  // Warm-up: load, go to Drafts (populates localStorage cache + persists tab),
  // and let the SW cache the bundle.
  await warm.goto(URL);
  await warm.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
  await warm.reload();
  await warm.waitForFunction(() => !!navigator.serviceWorker.controller, { timeout: 25000 });
  const draftsBtn = warm.getByRole('button', { name: 'Drafts' });
  await expect(draftsBtn).toBeVisible({ timeout: 20000 });
  for (let i = 0; i < 5; i++) {
    await draftsBtn.click();
    try { await expect(warm.locator('[data-item-id="pwa_d1"]')).toBeVisible({ timeout: 6000 }); break; }
    catch { await warm.waitForTimeout(700); }
  }
  await expect(warm.locator('[data-item-id="pwa_d1"]')).toBeVisible();
  // Confirm it was persisted.
  const persisted = await warm.evaluate(() => ({ tab: localStorage.getItem('morph-tab'), drafts: localStorage.getItem('morph-cache-drafts') }));
  expect(persisted.tab).toBe('drafts');
  expect(persisted.drafts).toContain('pwa_d1');
  await warm.close();

  // RESUME: backend unreachable (abort all /v1), new page in same context so SW
  // cache + localStorage persist. Cached draft + Drafts tab must render anyway.
  await ctx.unroute('**/v1/drafts');
  await ctx.unroute('**/v1/schedule');
  await ctx.unroute('**/v1/posted');
  await ctx.unroute('**/v1/asks');
  await ctx.route('**/v1/**', (r) => r.abort());

  const resume = await ctx.newPage();
  const t0 = Date.now();
  await resume.goto(URL, { waitUntil: 'commit' });
  // Restored tab + cached card visible WITHOUT a working backend.
  await expect(resume.locator('[data-tab="drafts"]')).toBeVisible({ timeout: 10000 });
  await expect(resume.locator('[data-item-id="pwa_d1"]')).toBeVisible({ timeout: 10000 });
  const ms = Date.now() - t0;
  console.log(`[pwa-resume] cached content visible ${ms}ms after resume (backend unreachable)`);
  await ctx.close();
});
