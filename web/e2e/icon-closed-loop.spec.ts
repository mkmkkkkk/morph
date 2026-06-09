import { test, expect } from '@playwright/test';

// CLOSED-LOOP proof that "change app icon" is REAL, not fake UI state.
// Selecting a preset must: (1) update the LIVE DOM <link rel=icon> and
// <link rel=apple-touch-icon> hrefs to the freshly-generated files (the piece
// that was missing → felt fake); (2) persist server-side (GET /v2/icon version
// bumps); (3) the served bytes truly become the chosen icon. (3) is asserted by
// the companion Bash check on /icon-src-<version>.png md5 == the chosen preset.
const TOKEN = process.env.MORPH_TOKEN || 'test-token';

test.describe('App Icon — real closed loop', () => {
  test('picking a preset updates live <link> tags + persists server-side', async ({ page }) => {
    page.on('pageerror', (e) => console.log('[pageerror]', e.message));

    await page.addInitScript((t) => localStorage.setItem('morph-auth', t as string), TOKEN);
    await page.goto('/');
    await page.waitForTimeout(1200);
    await page.locator('button', { hasText: /^Config$/ }).first().click();
    await page.waitForSelector('[data-testid="change-icon-btn"]', { timeout: 10000 });

    // Open the chooser (presets are no longer inline), then pick the distinct
    // Blackletter design.
    await page.locator('[data-testid="change-icon-btn"]').click();
    const blackletter = page.locator('[data-testid="icon-preset"][data-preset-src="/apple-icon-v3.png"]');
    await expect(blackletter).toBeVisible();

    const linkHref = (rel: string) => page.evaluate((r) => (document.querySelector(`link[rel="${r}"]`) as HTMLLinkElement | null)?.getAttribute('href') || null, rel);
    const iconBefore = await linkHref('icon');
    const appleBefore = await linkHref('apple-touch-icon');
    console.log('[test] <link rel=icon> before:', iconBefore);

    await blackletter.click();

    // ── (1) LIVE DOM links must change to the new versioned files ──
    await expect.poll(() => linkHref('icon'), { timeout: 15000 }).not.toBe(iconBefore);
    const iconAfter = await linkHref('icon');
    const appleAfter = await linkHref('apple-touch-icon');
    console.log('[test] <link rel=icon> after:', iconAfter, '| apple-touch after:', appleAfter);
    expect(iconAfter).toMatch(/\/favicon-v\d+\.png/);       // real generated file, versioned
    expect(appleAfter).toMatch(/\/apple-touch-icon-v\d+\.png/);
    expect(appleAfter).not.toBe(appleBefore);

    // ── honest note shown, and it does NOT fake the iOS home-screen icon ──
    const note = await page.locator('[data-testid="icon-note"]').textContent();
    console.log('[test] note:', note);
    expect(note).toContain('✓');
    expect(note?.toLowerCase()).toContain('home screen'); // honest about the iOS limit

    // ── (2) server persisted — GET /v2/icon returns the new version ──
    const served = await page.evaluate(async (t) => {
      const r = await fetch('/v2/icon', { headers: { Authorization: `Bearer ${t}` } });
      return r.json();
    }, TOKEN);
    console.log('[test] GET /v2/icon:', JSON.stringify(served));
    const version = (iconAfter || '').match(/favicon-(v\d+)\.png/)?.[1];
    expect(version).toBeTruthy();
    expect(served.src).toContain(version!); // manifest now points at the chosen version

    // Emit the version for the Bash byte-equality check.
    console.log('[verify] version=' + version);
  });
});
