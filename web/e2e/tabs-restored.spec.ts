import { test, expect } from '@playwright/test';

const TOKEN = process.env.MORPH_TOKEN || 'test-token';

test.describe('Tabs restored — Canvas/Drafts/Schedule/Config with collapsible Posted', () => {
  test('4 tabs visible + Schedule contains expandable Posted section', async ({ page }) => {
    page.on('console', m => console.log(`[browser:${m.type()}]`, m.text()));
    page.on('pageerror', e => console.log('[pageerror]', e.message));

    await page.goto('/');
    await page.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
    await page.reload();
    await page.waitForTimeout(6000);

    // ── Verdict 1: 4 tab buttons exist in tab bar ──
    const tabLabels = await page.evaluate(() => {
      const expected = ['Canvas', 'Drafts', 'Schedule', 'Config'];
      const found: string[] = [];
      for (const label of expected) {
        const btns = Array.from(document.querySelectorAll('button')).filter(b => (b.textContent || '').trim() === label);
        if (btns.length > 0) found.push(label);
      }
      return found;
    });
    console.log('[test] tabs found:', tabLabels);
    expect(tabLabels).toEqual(['Canvas', 'Drafts', 'Schedule', 'Config']);

    await page.screenshot({ path: '/tmp/tabs-1-four-tabs.png', fullPage: true });
    console.log('[test] screenshot 1: /tmp/tabs-1-four-tabs.png (4 tabs visible)');

    // ── Verdict 2: clicking Schedule reveals collapsible Posted section ──
    await page.locator('button', { hasText: /^Schedule$/ }).first().click();
    await page.waitForTimeout(2500);

    const toggleBtn = page.locator('button[data-toggle="posted"]').first();
    await expect(toggleBtn, 'Posted toggle button must exist inside Schedule tab').toBeVisible({ timeout: 8000 });
    const initialAria = await toggleBtn.getAttribute('aria-expanded');
    console.log('[test] initial Posted aria-expanded:', initialAria);
    expect(initialAria).toBe('false');

    await page.screenshot({ path: '/tmp/tabs-2-schedule-collapsed.png', fullPage: true });
    console.log('[test] screenshot 2: /tmp/tabs-2-schedule-collapsed.png (Schedule open, Posted folded)');

    // ── Verdict 3: clicking the toggle expands Posted ──
    await toggleBtn.click();
    await page.waitForTimeout(2500);
    const expanded = await toggleBtn.getAttribute('aria-expanded');
    console.log('[test] after-click Posted aria-expanded:', expanded);
    expect(expanded).toBe('true');

    const postedRegion = page.locator('div[data-region="posted-list"]').first();
    await expect(postedRegion, 'Posted list region must render once expanded').toBeVisible({ timeout: 5000 });

    await page.screenshot({ path: '/tmp/tabs-3-schedule-posted-expanded.png', fullPage: true });
    console.log('[test] screenshot 3: /tmp/tabs-3-schedule-posted-expanded.png (Posted expanded inside Schedule)');

    // ── Verdict 4: Canvas + Config tabs still clickable (existing functionality survives) ──
    const canvasReachable = await page.locator('button', { hasText: /^Canvas$/ }).first().isVisible();
    const configReachable = await page.locator('button', { hasText: /^Config$/ }).first().isVisible();
    expect(canvasReachable, 'Canvas tab button must be reachable').toBe(true);
    expect(configReachable, 'Config tab button must be reachable').toBe(true);

    console.log('[test] TABS RESTORED PASS — 4 tabs + collapsible Posted');
  });
});
