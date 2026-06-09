import { test, expect, devices } from '@playwright/test';

/**
 * Asks tab — iOS keyboard / textarea-drift regression (2026-05-29).
 *
 * Reported: focusing the answer textarea made it "drift" — cursor/field jumps,
 * layout pushed by the soft keyboard. Root causes + fixes under test:
 *   1. font-size < 16px → iOS Safari zooms on focus (shifts whole layout).
 *      Fix: textarea font-size = 16px (no zoom).
 *   2. No room above keyboard → field lands under it / Safari jumpy autoscroll.
 *      Fix: keyboard-aware paddingBottom + scrollPaddingBottom on the scroll
 *      container (app sets keyboardOpen=true on textarea focusin).
 *   3. Uncontrolled scroll fight. Fix: one smooth scrollIntoView post-settle.
 *
 * Runs under WebKit + iPhone 13 profile (closest engine to real iOS Safari).
 */

const URL = process.env.MORPH_URL || 'http://localhost:3001';
const TOKEN = process.env.MORPH_TOKEN || 'test-token';

test.use({ browserName: 'webkit', ...devices['iPhone 13'] });

test('iPhone: focusing the answer textarea does not drift', async ({ page }) => {
  await page.addInitScript((t) => { try { localStorage.setItem('morph-auth', t); } catch {} }, TOKEN);
  await page.goto(URL);

  // Seed auth header for the in-page fetches as well.
  await page.setExtraHTTPHeaders({ Authorization: `Bearer ${TOKEN}` });

  const asksTab = page.getByRole('button', { name: 'Asks' });
  await expect(asksTab).toBeVisible({ timeout: 20000 });
  // The bottom Origin-Terminal overlay (absolute, z-index 10) can sit over the
  // tab bar on a phone viewport. Dispatch the click straight to the button —
  // React's onClick handles the DOM click event regardless of the overlay.
  await asksTab.dispatchEvent('click');

  const container = page.locator('[data-tab="asks"]');
  await expect(container).toBeVisible();

  // Wait for the initial /v1/asks fetch to resolve — either cards render or
  // the empty-state shows. (Header text settles from "Loading..." too.)
  const cards = container.locator('[data-status="pending"]');
  await expect(async () => {
    const c = await cards.count();
    const empty = await container.getByText('No pending asks').count();
    expect(c + empty).toBeGreaterThan(0);
  }).toPass({ timeout: 10000 });

  const count = await cards.count();
  test.skip(count === 0, 'no pending asks to focus');

  const ta = cards.first().locator('textarea[data-field="answer"]');
  await expect(ta).toBeVisible();

  const vh = page.viewportSize()!.height;

  // (1) font-size must be ≥16px so iOS doesn't zoom on focus.
  const fontSize = await ta.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(fontSize).toBeGreaterThanOrEqual(16);

  // Geometry before focus.
  const before = (await ta.boundingBox())!;

  await ta.focus();
  await page.keyboard.type('does it drift?');
  // Let focusin → keyboardOpen → padding grow → smooth scrollIntoView settle.
  await page.waitForTimeout(600);

  // (2) keyboard-aware padding kicked in (container reserves room above kbd).
  const padBottom = await container.evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom));
  expect(padBottom).toBeGreaterThan(200);

  const after = (await ta.boundingBox())!;

  // (3) No horizontal drift / zoom — x and width stay put.
  expect(Math.abs(after.x - before.x)).toBeLessThan(2);
  expect(Math.abs(after.width - before.width)).toBeLessThan(2);

  // (4) Field stays fully on-screen (not shoved off-top, not under nothing).
  expect(after.y).toBeGreaterThanOrEqual(-1);
  expect(after.y + after.height).toBeLessThanOrEqual(vh + 1);

  // (5) Layout viewport not zoomed (visualViewport scale ~1).
  const scale = await page.evaluate(() => (window.visualViewport?.scale ?? 1));
  expect(scale).toBeLessThanOrEqual(1.01);
});
