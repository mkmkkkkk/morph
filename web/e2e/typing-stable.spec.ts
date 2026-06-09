import { test, expect } from '@playwright/test';

/**
 * 2026-05-29 — "type for 30s, the list must not move."
 *
 * The user's repeated pain ("draft 依然乱 refresh, 依然打字打不完"). Two re-render
 * sources disrupt a focused field on mobile Safari (an external re-render mid-IME
 * can reset the cursor / lose the value): (1) the 10s data poll replacing the
 * list array, (2) the 5s "updated Xs ago" force re-render of the whole tab.
 * Both are now gated on isUserEditing(). This test focuses the reply field and
 * types continuously for 30s while the data source keeps changing underneath,
 * then asserts: value never lost, field never blurred, and the list did NOT move
 * (card count, scroll position, and the focused card's screen position all hold).
 */

const URL = process.env.MORPH_URL || 'http://localhost:3001';
const TOKEN = process.env.MORPH_TOKEN || 'test-token';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
test.setTimeout(90000);

test('Asks: type continuously for 30s — list stays rock-solid, field keeps focus + value', async ({ page }) => {
  // The list GROWS on every fetch. If any poll fired while typing, the count
  // would climb and the cards would reflow under the cursor.
  let asksFetches = 0;
  await page.route('**/v1/asks', (r) => {
    asksFetches += 1;
    const asks = Array.from({ length: 6 + asksFetches }, (_, i) => ({
      id: `ask${i}`,
      title: `Pending ask ${i} that fills a card row`,
      detail: 'detail line one\ndetail line two',
      tag: 'test',
      ts_created: '2026-05-29T08:00:00Z',
    }));
    r.fulfill({ contentType: 'application/json', body: JSON.stringify({ asks }) });
  });
  await page.route('**/v1/drafts', (r) => r.fulfill({ contentType: 'application/json', body: '{"drafts":[]}' }));
  await page.route('**/v1/schedule', (r) => r.fulfill({ contentType: 'application/json', body: '{"scheduled":[]}' }));
  await page.route('**/v1/posted', (r) => r.fulfill({ contentType: 'application/json', body: '{"posted":[]}' }));

  await page.goto(URL);
  await page.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
  await page.reload();

  const btn = page.getByRole('button', { name: 'Asks' });
  await expect(btn).toBeVisible({ timeout: 20000 });
  const firstCard = page.locator('[data-tab="asks"] [data-item-id]').first();
  for (let i = 0; i < 5; i++) {
    await btn.click();
    try { await expect(firstCard).toBeVisible({ timeout: 6000 }); break; } catch { await page.waitForTimeout(700); }
  }
  await expect(firstCard).toBeVisible({ timeout: 6000 });

  const field = page.locator('[data-tab="asks"] textarea[data-field="answer"]').first();
  await field.scrollIntoViewIfNeeded();
  await field.focus();

  const scroller = page.locator('[data-tab="asks"]');
  const fetchesAtFocus = asksFetches;
  const cardsAtFocus = await page.locator('[data-tab="asks"] [data-item-id]').count();
  const scrollAtFocus = await scroller.evaluate((el) => el.scrollTop);
  const yAtFocus = (await firstCard.boundingBox())!.y;

  // Type continuously for ~30s in chunks, asserting stability along the way.
  const chunks = ['The first thing ', 'I want to say ', 'is that this ', 'reply box must ', 'stay perfectly ', 'still while I ', 'type a long ', 'multi-sentence ', 'answer without ', 'any jumping. '];
  let expected = '';
  for (const chunk of chunks) {
    await page.keyboard.type(chunk, { delay: 25 });
    expected += chunk;
    await page.waitForTimeout(2700); // ~3s/chunk × 10 ≈ 30s, spanning 3 poll ticks + 6 label ticks

    // Field still focused (the activeElement is our answer textarea).
    const focusedField = await page.evaluate(() => (document.activeElement as HTMLElement | null)?.getAttribute('data-field'));
    expect(focusedField, 'reply field keeps focus throughout typing').toBe('answer');
    // Value never lost.
    await expect(field).toHaveValue(expected);
  }

  // Nothing fired in the background → list never moved.
  expect(asksFetches, 'no /v1/asks poll fired during 30s of typing').toBe(fetchesAtFocus);
  expect(await page.locator('[data-tab="asks"] [data-item-id]').count(), 'card count unchanged').toBe(cardsAtFocus);
  expect(Math.abs((await scroller.evaluate((el) => el.scrollTop)) - scrollAtFocus), 'scroll position unchanged').toBeLessThanOrEqual(2);
  const yEnd = (await firstCard.boundingBox())!.y;
  expect(Math.abs(yEnd - yAtFocus), 'focused card did not move on screen').toBeLessThanOrEqual(2);
  await expect(field, 'full typed answer intact').toHaveValue(expected);

  await page.screenshot({ path: '/tmp/typing-stable.png' });

  // Blur → the gated poll + label catch up.
  await field.blur();
  await page.waitForTimeout(800);
  expect(asksFetches, 'poll catches up after blur').toBeGreaterThan(fetchesAtFocus);
});
