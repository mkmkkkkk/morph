import { test, expect } from '@playwright/test';

const TOKEN = process.env.MORPH_TOKEN || 'test-token';

test.describe('Drafts tab merged — pending + scheduled + Posted toggle', () => {
  test('3 tabs in bar; Drafts shows pending + scheduled + Posted button', async ({ page }) => {
    page.on('console', m => console.log(`[browser:${m.type()}]`, m.text()));
    page.on('pageerror', e => console.log('[pageerror]', e.message));

    await page.goto('/');
    await page.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
    await page.reload();
    await page.waitForTimeout(6000);

    // ── Verdict 1: 3 tabs only (Canvas, Drafts, Config) — no separate Schedule tab ──
    const tabLabels = await page.evaluate(() => {
      const candidates = ['Canvas', 'Drafts', 'Schedule', 'Config'];
      const found: string[] = [];
      for (const label of candidates) {
        const btns = Array.from(document.querySelectorAll('button')).filter(b => (b.textContent || '').trim() === label);
        if (btns.length > 0) found.push(label);
      }
      return found;
    });
    console.log('[test] tabs found:', tabLabels);
    expect(tabLabels).toEqual(['Canvas', 'Drafts', 'Config']);

    // Click Drafts tab
    await page.locator('button', { hasText: /^Drafts$/ }).first().click();
    await page.waitForTimeout(3000);

    // ── Verdict 2: Drafts tab shows header "Drafts (N) · Scheduled (M)" ──
    const headerText = await page.locator('div[data-tab="drafts"] span').first().textContent();
    console.log('[test] drafts header:', headerText);
    expect(headerText).toMatch(/Drafts \(\d+\) · Scheduled \(\d+\)/);

    await page.screenshot({ path: '/tmp/merged-1-drafts-open.png', fullPage: true });
    console.log('[test] screenshot 1: /tmp/merged-1-drafts-open.png');

    // ── Verdict 3: Posted toggle button exists inside Drafts tab ──
    const toggleBtn = page.locator('div[data-tab="drafts"] button[data-toggle="posted"]').first();
    await expect(toggleBtn, 'Posted toggle button must exist inside Drafts tab').toBeVisible({ timeout: 8000 });
    const initialAria = await toggleBtn.getAttribute('aria-expanded');
    expect(initialAria).toBe('false');

    // ── Verdict 4: clicking Posted toggle expands the list ──
    await toggleBtn.click();
    await page.waitForTimeout(2500);
    const afterAria = await toggleBtn.getAttribute('aria-expanded');
    expect(afterAria).toBe('true');

    const postedRegion = page.locator('div[data-region="posted-list"]').first();
    await expect(postedRegion, 'Posted list region must render once expanded').toBeVisible({ timeout: 5000 });

    await page.screenshot({ path: '/tmp/merged-2-posted-expanded.png', fullPage: true });
    console.log('[test] screenshot 2: /tmp/merged-2-posted-expanded.png');

    // ── Verdict 5: Canvas + Config still reachable (existing functionality survives) ──
    await page.locator('button', { hasText: /^Canvas$/ }).first().click();
    await page.waitForTimeout(1500);
    await page.screenshot({ path: '/tmp/merged-3-canvas-still-works.png', fullPage: true });
    console.log('[test] screenshot 3: /tmp/merged-3-canvas-still-works.png');

    console.log('[test] MERGED PASS — Drafts contains pending + scheduled + Posted toggle; Canvas/Config intact');
  });
});
