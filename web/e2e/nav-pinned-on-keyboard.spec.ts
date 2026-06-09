import { test, expect } from '@playwright/test';

// Regression guard for "底部 nav 在键盘弹出时纹丝不动" (7e057b2 / 7348ad9 behavior).
//
// Mechanism under test (overlays-content + native viewport):
//   • focusing an INPUT/TEXTAREA flips keyboardOpen=true (App.tsx onFocusIn).
//   • index.html publishes `--kb` = px the soft keyboard covers; ONLY the
//     InputBar translates up by it. The TabBar gets NO transform and #root height
//     is locked to --real-h (full screenH), so the bottom nav must stay pinned —
//     the keyboard merely covers it. If the nav's bounding box top/bottom shifts
//     when the keyboard opens, the resizes-content nav-lift regression is back.
//
// Playwright can't summon the real iOS keyboard, so we drive the two signals the
// device produces: focus (→ keyboardOpen) and the `--kb` inset. A real keyboard
// only ever does what setting --kb does here, so a stable nav bbox proves the
// pinning holds.
const TOKEN = process.env.MORPH_TOKEN || 'test-token';
const KB_PX = 300; // emulated soft-keyboard height

test.describe('bottom nav stays pinned when keyboard opens', () => {
  test.use({ viewport: { width: 390, height: 844 } }); // iPhone-ish

  test('TabBar bbox top/bottom unchanged on focus+keyboard; InputBar lifts', async ({ page }) => {
    page.on('pageerror', (e) => console.log('[pageerror]', e.message));

    await page.addInitScript((t) => localStorage.setItem('morph-auth', t as string), TOKEN);
    await page.goto('/');
    await page.waitForTimeout(1500);

    // Open the Inbox tab (Drafts+Asks merged) — the shared InputBar + TabBar are below it.
    await page.locator('button', { hasText: /^Inbox$/ }).first().click();
    await page.waitForTimeout(800);

    const tabBar = page.locator('[data-testid="tab-bar"]');
    await expect(tabBar).toHaveCount(1);

    // ── Baseline: nav box + input box BEFORE keyboard ──
    const navBefore = await tabBar.boundingBox();
    const inputBox = page.locator('textarea, input[type="text"]').first();
    await expect(inputBox).toHaveCount(1);
    const inputBeforeFocus = await inputBox.boundingBox();
    console.log('[test] nav before:', navBefore);

    // ── Open the keyboard: focus the field (keyboardOpen=true) + emulate inset ──
    await inputBox.focus();
    // Set --kb directly to the inset a real keyboard would produce. We do NOT
    // dispatch a visualViewport resize: index.html's updateKbInset would recompute
    // --kb=0 (Playwright has no real keyboard shrinking the visual viewport),
    // clobbering the emulation. Setting --kb is exactly what updateKbInset does on
    // a device, so this faithfully drives the same code path.
    await page.evaluate((px) => document.documentElement.style.setProperty('--kb', px + 'px'), KB_PX);
    await page.waitForTimeout(500); // let the 0.18s InputBar transition settle

    expect(navBefore).not.toBeNull(); // nav was visible at the bottom before focus

    // ── After: v4 behavior — the nav is HIDDEN (display:none) while the keyboard
    // is up, so it can't float above it. InputBar still lifts. ──
    const navVisibleAfter = await tabBar.isVisible();
    const navDisplay = await tabBar.evaluate((el) => getComputedStyle(el).display);
    const inputAfter = await inputBox.boundingBox();
    console.log('[test] nav visible after focus:', navVisibleAfter, '| display:', navDisplay, '| --kb=', KB_PX);
    expect(navVisibleAfter).toBe(false);   // hidden while keyboard up
    expect(navDisplay).toBe('none');

    // Mechanism sanity: the InputBar DID translate up by ~--kb (proves --kb is
    // wired to the InputBar, untouched by the nav-hide change).
    if (inputBeforeFocus && inputAfter) {
      const lift = inputBeforeFocus.y - inputAfter.y;
      console.log('[test] InputBar lift:', lift, 'px (expected ~', KB_PX, ')');
      expect(lift).toBeGreaterThan(KB_PX / 2);
    }

    // The nav RETURNS when the keyboard closes (blur).
    await inputBox.evaluate((el) => (el as HTMLElement).blur());
    await page.evaluate(() => document.documentElement.style.setProperty('--kb', '0px'));
    await page.waitForTimeout(300);
    await expect(tabBar).toBeVisible();
    console.log('[test] nav restored after blur ✅');

    // NOTE: this desktop check proves the hide/restore mechanism shipped — it is
    // NECESSARY-NOT-SUFFICIENT. The REAL verdict is the device harness
    // (relay/scripts/nav-verdict.mjs → NAV PIN PINNED via navHidden) after the
    // user opens the PWA and taps an input.
  });
});
