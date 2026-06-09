import { test, expect } from '@playwright/test';

/**
 * 2026-05-29 — Pause the 10s list poll while the user is typing.
 *
 * Root cause (second one, after the keyboard pin): AsksTab/DraftsTab poll the
 * relay every 10s and `setAsks`/`setPending` replace the list array → re-render.
 * Firing mid-typing made the cards "run around" and the focused input lose its
 * place — user couldn't finish typing ("一直跳来跳去"). useGuardedPoll now skips
 * any tick while an input/textarea is focused, and catches up once on blur.
 *
 * This test waits past the real 10s interval with the reply field focused and
 * asserts the /v1/asks poll does NOT re-fire (the ever-growing list never
 * replaces what's on screen and the typed value survives); on blur it catches up.
 */

const URL = process.env.MORPH_URL || 'http://localhost:3001';
const TOKEN = process.env.MORPH_TOKEN || 'test-token';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

const baseAsks = Array.from({ length: 6 }, (_, i) => ({
  id: `ask${i}`,
  title: `Pending ask ${i} that fills a card row`,
  detail: 'detail line one\ndetail line two',
  tag: 'test',
  ts_created: '2026-05-29T08:00:00Z',
}));

test('Asks: 10s poll pauses while typing a reply, catches up on blur', async ({ page }) => {
  // The /v1/asks list GROWS by one on every fetch. If the poll ran while the
  // user is typing, the visible ask count would climb and the list would
  // re-render under the cursor. We assert the count is frozen during typing.
  let asksFetches = 0;
  await page.route('**/v1/asks', (r) => {
    asksFetches += 1;
    const asks = Array.from({ length: 6 + asksFetches }, (_, i) => ({
      ...baseAsks[i % baseAsks.length],
      id: `ask${i}`,
      title: `Pending ask ${i} that fills a card row`,
    }));
    r.fulfill({ contentType: 'application/json', body: JSON.stringify({ asks }) });
  });
  await page.route('**/v1/drafts', (r) => r.fulfill({ contentType: 'application/json', body: '{"drafts":[]}' }));
  await page.route('**/v1/schedule', (r) => r.fulfill({ contentType: 'application/json', body: '{"scheduled":[]}' }));
  await page.route('**/v1/posted', (r) => r.fulfill({ contentType: 'application/json', body: '{"posted":[]}' }));

  await page.goto(URL);
  await page.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
  await page.reload();

  // Open the Asks tab.
  const btn = page.getByRole('button', { name: 'Asks' });
  await expect(btn).toBeVisible({ timeout: 20000 });
  const firstCard = page.locator('[data-tab="asks"] [data-item-id]').first();
  for (let i = 0; i < 5; i++) {
    await btn.click();
    try { await expect(firstCard).toBeVisible({ timeout: 6000 }); break; } catch { await page.waitForTimeout(700); }
  }
  await expect(firstCard).toBeVisible({ timeout: 6000 });

  // Focus the reply textarea on a card and start typing.
  const field = page.locator('[data-tab="asks"] textarea[data-field="answer"]').first();
  await field.scrollIntoViewIfNeeded();
  await field.focus();
  const fetchesAtFocus = asksFetches;
  const cardsAtFocus = await page.locator('[data-tab="asks"] [data-item-id]').count();

  // Type slowly across several real 10s poll windows would be too slow; instead
  // assert no poll fired across a window LONGER than the real interval by
  // watching the request counter (the guard skips the tick, so it stays put).
  await field.type('this is my carefully typed reply', { delay: 30 });
  // Wait well past a poll tick while still focused.
  await page.waitForTimeout(12000);

  // Poll must NOT have re-fired while focused → list frozen, value intact.
  expect(asksFetches, 'no /v1/asks poll while typing').toBe(fetchesAtFocus);
  const cardsWhileTyping = await page.locator('[data-tab="asks"] [data-item-id]').count();
  expect(cardsWhileTyping, 'card list not replaced while typing').toBe(cardsAtFocus);
  await expect(field, 'typed value survives the poll window').toHaveValue('this is my carefully typed reply');

  await page.screenshot({ path: '/tmp/pollpause-fix.png' });

  // Blur → the guarded poll catches up exactly once.
  await field.blur();
  await page.waitForTimeout(800);
  expect(asksFetches, 'poll catches up on blur').toBeGreaterThan(fetchesAtFocus);
});
