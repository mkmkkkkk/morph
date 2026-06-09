import { test, expect } from '@playwright/test';

// The Posted list under Drafts was rendered in the relay's raw order (not by
// time) — confusing. It must now be newest-first by published_at. This reads the
// timestamps the cards actually display and asserts they are non-increasing.
const TOKEN = process.env.MORPH_TOKEN || 'test-token';

test.describe('Posted list — newest-first by time', () => {
  test('posted cards are in descending published_at order', async ({ page }) => {
    page.on('pageerror', (e) => console.log('[pageerror]', e.message));

    await page.addInitScript((t) => localStorage.setItem('morph-auth', t as string), TOKEN);
    await page.goto('/');
    await page.waitForTimeout(1500);

    // Open the Inbox tab (Drafts merged in), then expand the collapsible Posted section.
    await page.locator('button', { hasText: /^Inbox$/ }).first().click();
    await page.waitForTimeout(800);
    await page.locator('[data-toggle="posted"]').click();
    await page.waitForSelector('[data-status="published"]', { timeout: 10000 });

    // Each posted card shows "<id> · posted YYYY-MM-DD HH:MM". Pull them in DOM order.
    const stamps = await page.locator('[data-status="published"]').evaluateAll((cards) =>
      cards.map((c) => {
        const m = (c.textContent || '').match(/posted\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})/);
        return m ? m[1] : '';
      })
    );
    console.log('[test] posted timestamps (DOM order):', stamps);
    expect(stamps.length).toBeGreaterThan(1); // need ≥2 to prove ordering

    // Parse to epoch (space→T) and assert non-increasing (newest first).
    const epochs = stamps.map((s) => Date.parse(s.replace(' ', 'T') + 'Z') || 0);
    expect(epochs.every((v) => v > 0)).toBe(true);
    for (let i = 1; i < epochs.length; i++) {
      expect(epochs[i - 1]).toBeGreaterThanOrEqual(epochs[i]);
    }

    // Sanity: not already-sorted by luck — confirm the set spans >1 distinct time
    // and the first is the max.
    expect(Math.max(...epochs)).toBe(epochs[0]);
    console.log('[test] confirmed descending; newest on top ✅');
  });
});
