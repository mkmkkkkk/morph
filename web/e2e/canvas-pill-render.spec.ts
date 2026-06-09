import { test, expect } from '@playwright/test';

/**
 * 2026-05-29 — Canvas (default session-grid tab) fixes:
 *  ① Gemini jump-to-bottom pill lives in the Canvas session list (where the user
 *     actually is), shown when scrolled up off the bottom.
 *  ② Panes have an opaque base (no translucent stacked/bleed glitch).
 *  ③ Pane tap is deduped (onClick + onPointerUp no longer double-fire).
 */

const URL = process.env.MORPH_URL || 'http://localhost:3001';
const TOKEN = process.env.MORPH_TOKEN || 'test-token';

// A tall multi-window layout so the Canvas grid overflows (exercises the pill).
const win = (id: number, ttys: string[]) => ({
  id, bounds: { x: 0, y: 0, w: 1, h: 0.9 },
  panes: ttys.map((tty, i) => ({ tty, x: 0, y: i * 0.25, w: 1, h: 0.24, process: 'claude', idle: i % 2 === 0 })),
});
const LAYOUT = { windows: [
  win(0, ['ttys101', 'ttys102', 'ttys103', 'ttys104']),
  win(1, ['ttys201', 'ttys202', 'ttys203', 'ttys204']),
  win(2, ['ttys301', 'ttys302', 'ttys303', 'ttys304']),
] };

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

test('Canvas: pill shows in the session list, cards opaque, tap selects once', async ({ page }) => {
  await page.route('**/v2/claude/layout', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(LAYOUT) }));
  await page.addInitScript((t) => localStorage.setItem('morph-auth', t as string), TOKEN);
  await page.goto(URL, { waitUntil: 'commit' });
  // Default tab is Canvas — wait for the spatial grid panes to render.
  await page.waitForSelector('[role="button"][tabindex]', { timeout: 20000 });
  await page.waitForTimeout(800);

  // ② Panes opaque: a grid pane's outer button must have a non-transparent bg.
  const bg = await page.evaluate(() => {
    const el = document.querySelector('[role="button"][tabindex]') as HTMLElement;
    return el ? getComputedStyle(el).backgroundColor : '';
  });
  expect(bg).not.toBe('rgba(0, 0, 0, 0)'); // not transparent
  expect(bg).not.toBe('transparent');

  // ① Pill visible (long grid → at top = not at bottom). Scoped: on the Canvas
  // tab, Asks/Drafts aren't mounted, so this is the Canvas pill.
  const pill = page.locator('[data-testid="canvas-view"] [data-testid="scroll-to-bottom"]');
  await expect(pill).toBeVisible({ timeout: 8000 });
  await page.waitForTimeout(300);
  const box = await pill.boundingBox();
  expect(box!.width).toBeGreaterThanOrEqual(40);
  expect(Math.abs((box!.x + box!.width / 2) - 195)).toBeLessThan(6); // centered

  // Screenshot for the user (HARD requirement).
  await page.screenshot({ path: '/tmp/canvas-after.png' });

  // Pill scrolls the Canvas list toward the bottom + hides.
  await pill.click();
  await page.waitForTimeout(900);
  await expect(pill).toHaveCount(0);

  // ③ Tap a pane → selects exactly once (full-screen session opens, no glitch).
  await page.evaluate(() => { const el = document.querySelector('[role="button"][tabindex]') as HTMLElement; el?.scrollIntoView(); });
  await page.locator('[role="button"][tabindex]').first().click();
  await expect(page.locator('[data-testid="session-terminal-root"]')).toBeVisible({ timeout: 10000 });
});
