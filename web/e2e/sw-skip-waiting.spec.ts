import { test, expect } from '@playwright/test';
import { readFileSync, writeFileSync } from 'fs';
import { resolve } from 'path';

/**
 * 2026-05-29 — the "Refresh" toast must actually update.
 * A new SW now WAITS (no install-time skipWaiting); a plain reload would re-run
 * the OLD controller. Fix: Refresh → postMessage SKIP_WAITING to the waiting SW
 * → it activates → `controllerchange` → reload onto the NEW controller.
 *
 * We genuinely deploy a second SW (write dist/sw.js with a new CACHE_NAME, which
 * the relay serves), let it install + WAIT, then prove tapping Refresh swaps the
 * controller to the new version (its cache appears, the old one is deleted).
 * Playwright routes can't intercept the browser's SW-script fetch, so the file
 * must really change on disk.
 */

const APP_URL = process.env.MORPH_URL || 'http://localhost:3001';
const TOKEN = process.env.MORPH_TOKEN || 'test-token';
const SW_PATH = resolve(process.cwd(), 'dist/sw.js');
const NEW_CACHE = 'morph-shell-v10-NEW';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

test('waiting SW + Refresh → controller swaps to the new version (not the old)', async ({ browser }) => {
  const original = readFileSync(SW_PATH, 'utf-8');
  expect(original).toContain("const CACHE_NAME = 'morph-shell-v10';");
  const ctx = await browser.newContext();
  try {
    // Clean slate (the browser profile can carry a SW/caches from prior runs).
    const clean = await ctx.newPage();
    await clean.goto(APP_URL);
    await clean.evaluate(async () => {
      for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
      for (const k of await caches.keys()) await caches.delete(k);
    });
    await clean.close();

    // Visit 1 — install the real SW (v10) and let it control.
    const page = await ctx.newPage();
    await page.goto(APP_URL);
    await page.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
    await page.reload();
    await page.waitForFunction(() => !!navigator.serviceWorker.controller, { timeout: 25000 });
    await page.waitForFunction(() => caches.keys().then((k) => k.includes('morph-shell-v10')), { timeout: 10000 });

    // Deploy a genuinely different SW (new CACHE_NAME) → installs and WAITS.
    writeFileSync(SW_PATH, original.replace("const CACHE_NAME = 'morph-shell-v10';", `const CACHE_NAME = '${NEW_CACHE}';`));
    await page.evaluate(async () => { const r = await navigator.serviceWorker.getRegistration(); await r?.update(); });

    // New SW reaches "waiting"; the app shows the update toast (poll/updatefound).
    await page.waitForFunction(() => navigator.serviceWorker.getRegistration().then((r) => !!r?.waiting), { timeout: 15000 });
    const toast = page.locator('[data-testid="update-toast"]');
    await expect(toast).toBeVisible({ timeout: 8000 });
    await page.screenshot({ path: '/tmp/refresh-fix.png' });

    // Tap Refresh → SKIP_WAITING → controllerchange → reload onto the NEW SW.
    await page.locator('[data-testid="update-refresh"]').click();

    // The new SW activates (deleting the old cache via its activate) and the page
    // reloads onto it. Poll tolerantly across the reload navigation: success =
    // the new cache present AND the old one gone (= new controller, not stale).
    let swapped = false;
    for (let i = 0; i < 20 && !swapped; i++) {
      await page.waitForTimeout(700);
      const ks = await page.evaluate(() => caches.keys()).catch(() => null); // null mid-navigation
      if (ks && ks.includes(NEW_CACHE) && !ks.includes('morph-shell-v10')) swapped = true;
    }
    expect(swapped, 'after Refresh the new SW must control and the old cache be gone').toBe(true);
  } finally {
    writeFileSync(SW_PATH, original); // always restore the real SW
    await ctx.close();
  }
});
