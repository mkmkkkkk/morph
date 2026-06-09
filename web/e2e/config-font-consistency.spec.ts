import { test, expect } from '@playwright/test';

// The premium Config folds (v30) used an invented header type scale (text-primary
// 14/700/0.8) that read as a different font from the rest of the app. This proves
// the collapsible section headers now share the EXACT computed typography of the
// app's canonical <Section> header (var(--text-label) 13/600/0.5) and inherit the
// same --font-body as every other tab — i.e. no bespoke font in Config.
const TOKEN = process.env.MORPH_TOKEN || 'test-token';

const typaff = (el: Element) => {
  const s = getComputedStyle(el);
  return { fontFamily: s.fontFamily, fontSize: s.fontSize, fontWeight: s.fontWeight, letterSpacing: s.letterSpacing, textTransform: s.textTransform };
};

test.describe('Config typography consistency', () => {
  test('collapsible headers match the plain Section header + app body font', async ({ page }) => {
    page.on('pageerror', (e) => console.log('[pageerror]', e.message));
    await page.addInitScript((t) => localStorage.setItem('morph-auth', t as string), TOKEN);
    await page.goto('/');
    await page.waitForTimeout(1200);
    await page.locator('button', { hasText: /^Config$/ }).first().click();
    await page.waitForSelector('[data-testid="change-icon-btn"]', { timeout: 10000 });

    // Canonical plain Section header ("Appearance") vs a collapsible header ("Sessions").
    const plain = await page.getByText('Appearance', { exact: true }).evaluate(typaff);
    const sessions = await page.locator('[data-testid="sessions-section"]').getByText('Sessions', { exact: true }).evaluate(typaff);
    const debug = await page.locator('[data-testid="debug-section"]').getByText('Debug', { exact: true }).evaluate(typaff);
    const devices = await page.locator('[data-testid="devices-section"]').getByText('Devices', { exact: true }).evaluate(typaff);
    const bodyFont = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--font-body').trim());
    console.log('[test] plain  :', JSON.stringify(plain));
    console.log('[test] sessions:', JSON.stringify(sessions));
    console.log('[test] --font-body:', bodyFont);

    // All three collapsible headers must match the plain Section header EXACTLY.
    for (const [name, t] of [['sessions', sessions], ['debug', debug], ['devices', devices]] as const) {
      expect(t.fontFamily, name + ' fontFamily').toBe(plain.fontFamily);
      expect(t.fontSize, name + ' fontSize').toBe(plain.fontSize);
      expect(t.fontWeight, name + ' fontWeight').toBe(plain.fontWeight);
      expect(t.letterSpacing, name + ' letterSpacing').toBe(plain.letterSpacing);
      expect(t.textTransform, name + ' textTransform').toBe(plain.textTransform);
    }
    // And the header font is the app body font (system stack), 13px / 600 —
    // NOT the bespoke 14/700 nor a UA button font (Arial). The browser normalizes
    // the computed family (drops BlinkMacSystemFont), so assert it resolves to the
    // system stack (apple-system / system-ui) rather than string-equality with the
    // raw --font-body var.
    expect(plain.fontSize).toBe('13px');
    expect(plain.fontWeight).toBe('600');
    expect(sessions.fontFamily.toLowerCase()).toMatch(/apple-system|system-ui/);
    expect(sessions.fontFamily.toLowerCase()).not.toContain('arial');
    expect(bodyFont.toLowerCase()).toContain('apple-system'); // --font-body is the system stack

    await page.screenshot({ path: '/tmp/config-font-consistency.png', fullPage: true });
    console.log('[test] Config headers typographically identical to app norm ✅');
  });
});
