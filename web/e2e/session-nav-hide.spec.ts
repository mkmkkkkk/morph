import { test, expect } from '@playwright/test';

// The session conversation view ("Message this session…") had its bottom bar (the
// disabled TabBar placeholder) floating above the keyboard on iOS. v5 hides it
// when the keyboard is up — via window.innerHeight<screen.height*0.85 on the real
// standalone PWA, OR the keyboardOpen focus heuristic (which is what this desktop
// check exercises, since headless isn't standalone). Necessary-not-sufficient;
// the real verdict is relay/scripts/nav-verdict.mjs on the device.
const TOKEN = process.env.MORPH_TOKEN || 'test-token';

test.describe('session view bottom bar hides when keyboard opens', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('session TabBar visible at rest, hidden on input focus, restored on blur', async ({ page }) => {
    page.on('pageerror', (e) => console.log('[pageerror]', e.message));

    // Mount the SessionTerminal directly (TTY session id).
    await page.addInitScript((t) => {
      localStorage.setItem('morph-auth', t as string);
      sessionStorage.setItem('morph-selected-session', JSON.stringify({ id: 'tty:navhide', display: 'Nav Hide Test' }));
    }, TOKEN);
    await page.goto('/');
    await page.waitForSelector('[data-testid="session-terminal-root"]', { timeout: 15000 });

    // The only tab-bar mounted in the session view is the session's disabled bar.
    const tabBar = page.locator('[data-testid="tab-bar"]');
    await expect(tabBar).toBeVisible(); // at rest: shown

    // Focus the session InputBar textarea → keyboard "opens".
    // The session InputBar textarea (the visible one; the hidden main-view InputBar
    // textarea is display:none while a session is open).
    const input = page.getByPlaceholder('Message this session...');
    await expect(input).toBeVisible();
    await input.focus();
    await page.waitForTimeout(400);
    const active = await page.evaluate(() => document.activeElement?.tagName || 'none');
    console.log('[diag] activeElement after focus:', active);

    // v5: the bottom bar must be hidden (display:none) — not floating.
    const visible = await tabBar.isVisible();
    const display = await tabBar.evaluate((el) => getComputedStyle(el).display).catch(() => 'detached');
    console.log('[test] session bar visible after focus:', visible, '| display:', display);
    expect(visible).toBe(false);

    // Restored when the keyboard closes.
    await input.evaluate((el) => (el as HTMLElement).blur());
    await page.evaluate(() => document.documentElement.style.setProperty('--kb', '0px'));
    await page.waitForTimeout(300);
    await expect(tabBar).toBeVisible();
    console.log('[test] session bar restored after blur ✅');
  });
});
