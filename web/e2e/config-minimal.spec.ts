import { test, expect } from '@playwright/test';

// Config tab minimal cleanup (4 additive folds/renames):
//   1. App Icon presets — collapsed by default (few visible), expand → all.
//   2. Sessions — collapsible, default folded.
//   3. Environments → "Devices" — minimal cards; config behind "Manage" (folded).
//   4. Debug — collapsible, default folded.
// Asserts default-collapsed state AND that expanding restores full content.
const TOKEN = process.env.MORPH_TOKEN || 'test-token';

test.describe('Config tab — minimal default + expandable', () => {
  test('4 sections collapse by default and expand on demand', async ({ page }) => {
    page.on('pageerror', (e) => console.log('[pageerror]', e.message));

    await page.addInitScript((t) => localStorage.setItem('morph-auth', t as string), TOKEN);
    await page.goto('/');
    await page.waitForTimeout(1200);
    await page.locator('button', { hasText: /^Config$/ }).first().click();
    await page.waitForSelector('[data-testid="change-icon-btn"]', { timeout: 10000 });

    // Default (all folded) — premium sections, not cramped strips. Scroll the
    // folded Sessions/Debug/Devices into view (ConfigTab scrolls internally).
    await page.locator('[data-testid="devices-section"]').scrollIntoViewIfNeeded();
    await page.waitForTimeout(200);
    await page.screenshot({ path: '/tmp/config-folded.png' });

    // ── #1 App Icon: NO inline preset gallery by default; "Change Icon" reveals it ──
    const presets = page.locator('[data-testid="icon-preset"]');
    const changeBtn = page.locator('[data-testid="change-icon-btn"]');
    await expect(page.locator('[data-testid="icon-presets"]')).toHaveCount(0); // not inline
    await expect(presets).toHaveCount(0);
    await changeBtn.click(); // open the chooser
    await expect(presets).toHaveCount(6);
    await changeBtn.click(); // close it again

    // ── #2 Sessions: collapsible, default folded ──
    const sessions = page.locator('[data-testid="sessions-section"]');
    await expect(sessions).toHaveAttribute('data-open', '0'); // folded
    // Body not shown while folded (no session rows / "No active sessions" visible).
    await sessions.click();
    await expect(sessions).toHaveAttribute('data-open', '1'); // expands

    // ── #4 Debug: collapsible, default folded ──
    const debug = page.locator('[data-testid="debug-section"]');
    await expect(debug).toHaveAttribute('data-open', '0');
    // Remote Logging toggle hidden while folded.
    await expect(page.getByText('Remote Logging')).toBeHidden();
    await debug.click();
    await expect(debug).toHaveAttribute('data-open', '1');
    await expect(page.getByText('Remote Logging')).toBeVisible(); // full content on expand

    // ── #3 Environments → "Devices": premium collapsible, default folded ──
    const devices = page.locator('[data-testid="devices-section"]');
    await expect(devices).toHaveAttribute('data-open', '0');
    await expect(page.locator('[data-testid="devices-list"]')).toHaveCount(0); // body unmounted while folded
    await devices.click();
    await expect(devices).toHaveAttribute('data-open', '1');
    await expect(page.locator('[data-testid="devices-list"]')).toBeVisible(); // clean device cards on expand
    const manage = page.locator('[data-testid="devices-manage-toggle"]');
    await expect(manage).toBeVisible();
    await manage.click();
    await expect(page.getByRole('button', { name: '+ Add Device' })).toBeVisible(); // config restored

    await page.screenshot({ path: '/tmp/config-minimal.png', fullPage: true });
    console.log('[test] all 4 sections minimal-by-default + expandable ✅');
  });
});
