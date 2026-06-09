import { test, expect } from '@playwright/test';

// Acceptance for the MINIMAL App Icon section in Config (user 2026-05-31).
// The DEFAULT view shows only: the current icon + a "Change Icon" button + the
// hint — NO inline preset gallery. The preset gallery (+ custom upload) live in
// a chooser that appears ONLY after tapping "Change Icon". This test proves:
// (1) default — no inline preset gallery at all; (2) tapping "Change Icon"
// reveals the chooser with the full preset set; (3) a preset is selectable and
// actually switches the live icon.
const TOKEN = process.env.MORPH_TOKEN || 'test-token';
const FULL = 6; // ICON_PRESETS.length

test.describe('Config → App Icon (minimal default, chooser-on-demand)', () => {
  test('default has no inline gallery · Change Icon reveals presets · a preset takes effect', async ({ page }) => {
    page.on('pageerror', (e) => console.log('[pageerror]', e.message));

    await page.addInitScript((t) => localStorage.setItem('morph-auth', t as string), TOKEN);
    await page.goto('/');
    await page.waitForTimeout(1200);

    // Open Config tab; wait on the always-present Change Icon button (NOT the gallery).
    await page.locator('button', { hasText: /^Config$/ }).first().click();
    await page.waitForSelector('[data-testid="change-icon-btn"]', { timeout: 10000 });

    const presets = page.locator('[data-testid="icon-preset"]');
    const gallery = page.locator('[data-testid="icon-presets"]');
    const chooser = page.locator('[data-testid="icon-chooser"]');
    const changeBtn = page.locator('[data-testid="change-icon-btn"]');

    // ── Verdict 1: DEFAULT — NO inline preset gallery (only Change Icon) ──
    await expect(changeBtn).toBeVisible();
    await expect(gallery).toHaveCount(0);
    await expect(chooser).toHaveCount(0);
    await expect(presets).toHaveCount(0);
    console.log('[test] default: no inline preset gallery ✅');
    await page.screenshot({ path: '/tmp/icon-default-no-gallery.png', fullPage: true });

    // ── Verdict 2: tapping "Change Icon" reveals the chooser with ALL presets ──
    await changeBtn.click();
    await expect(chooser).toBeVisible();
    await expect(presets).toHaveCount(FULL);
    await expect(page.locator('[data-testid="icon-upload-btn"]')).toBeVisible();
    console.log('[test] chooser revealed with', FULL, 'presets + upload ✅');

    // ── Verdict 3: a preset is still selectable + takes effect ──
    const preview = page.locator('img[alt="App Icon"]');
    await expect(preview).toHaveCount(1);
    const srcBefore = await preview.getAttribute('src');
    console.log('[test] preview src before:', srcBefore);

    // Blackletter (apple-icon-v3) — a design distinct from the default Terminal icon.
    const blackletter = page.locator('[data-testid="icon-preset"][data-preset-src="/apple-icon-v3.png"]');
    await expect(blackletter).toHaveCount(1);
    await blackletter.click();

    // Effect: the relay resizes + rewrites manifest, returns a new versioned src;
    // the preview <img> must swap to it (proves the switch actually applied).
    await expect
      .poll(async () => await preview.getAttribute('src'), { timeout: 15000 })
      .not.toBe(srcBefore);
    const srcAfter = await preview.getAttribute('src');
    console.log('[test] preview src after:', srcAfter);
    expect(srcAfter).toBeTruthy();

    // The chosen preset is now highlighted (aria-pressed) — accurate selection.
    await expect(blackletter).toHaveAttribute('aria-pressed', 'true');

    await page.screenshot({ path: '/tmp/icon-presets.png', fullPage: true });
  });
});
