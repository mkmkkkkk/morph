import { test, expect } from '@playwright/test';

/**
 * Regression: Drafts/Asks must NOT flash (blank → repopulate) on the 10s poll.
 *
 * Root cause (fixed 2026-05-30): the relay's /v1/drafts returned HTTP 200
 * `{drafts:[]}` on ANY content_pm error/timeout. The client trusted r.ok and
 * called setPending([]), unmounting every card (blog favicon <img> + preview
 * <iframe> reload) — then the next good poll remounted them = whole-page flash.
 *
 * Two contracts locked here, both on the CLIENT (the server is stubbed):
 *  1. A FAILED refetch (5xx) must keep the last good list — never blank.
 *     (The relay now serves last-good, so the client only ever sees a genuine
 *      empty as a real "no drafts"; a transient failure shows as 5xx.)
 *  2. A refetch returning IDENTICAL data must not remount the cards — the exact
 *     same DOM nodes survive, so nothing reloads or moves ("纹丝不动").
 */

const URL = process.env.MORPH_URL || 'http://localhost:8080';
const TOKEN = process.env.MORPH_TOKEN || 'test-token';

const ONE_DRAFT = {
  drafts: [{
    id: 'c_flashtest', channel: 'x', title: 'Flash regression draft',
    body: 'hello world', submitted_at: '2026-05-30', tags: [], angle: '',
  }],
};

async function bootDrafts(page: any, draftsHandler: (route: any) => void) {
  await page.route('**/v1/drafts', draftsHandler);
  await page.route('**/v1/schedule', (r: any) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ scheduled: [] }) }));
  await page.route('**/v1/posted', (r: any) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ posted: [] }) }));
  await page.route('**/v1/asks', (r: any) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ asks: [] }) }));
  await page.goto(URL);
  await page.evaluate((t: string) => localStorage.setItem('morph-auth', t), TOKEN);
  await page.reload();
  const btn = page.getByRole('button', { name: 'Drafts' });
  await expect(btn).toBeVisible({ timeout: 15000 });
  await btn.click();
}

async function foreground(page: any) {
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

test('a failed (5xx) refetch keeps the last good draft list — no blank', async ({ page }) => {
  let calls = 0;
  await bootDrafts(page, (route: any) => {
    calls += 1;
    if (calls === 1) {
      route.fulfill({ contentType: 'application/json', body: JSON.stringify(ONE_DRAFT) });
    } else {
      // Simulate content_pm timeout: the relay now surfaces this as 5xx
      // (NOT an empty 200). The list must survive it.
      route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'content_pm timeout' }) });
    }
  });

  const card = page.locator('[data-item-id="c_flashtest"]');
  await expect(card).toBeVisible({ timeout: 10000 });

  // Trigger several failing refetches via foreground-resume (faster than the 10s poll).
  for (let i = 0; i < 3; i++) { await foreground(page); await page.waitForTimeout(400); }

  expect(calls, 'refetches must have fired').toBeGreaterThan(1);
  await expect(card, 'card must NOT blank on a failed refetch').toBeVisible();
});

test('an identical refetch does not remount the cards (纹丝不动)', async ({ page }) => {
  await bootDrafts(page, (route: any) =>
    route.fulfill({ contentType: 'application/json', body: JSON.stringify(ONE_DRAFT) }));

  const card = page.locator('[data-item-id="c_flashtest"]');
  await expect(card).toBeVisible({ timeout: 10000 });

  // Tag the live DOM node. If the card remounts, the new node won't carry the tag.
  await page.evaluate(() => {
    const el = document.querySelector('[data-item-id="c_flashtest"]') as any;
    if (el) el.__flashMarker = 'orig';
  });

  for (let i = 0; i < 4; i++) { await foreground(page); await page.waitForTimeout(400); }

  const stillSame = await page.evaluate(() => {
    const el = document.querySelector('[data-item-id="c_flashtest"]') as any;
    return el?.__flashMarker === 'orig';
  });
  expect(stillSame, 'identical refetch must reuse the same DOM node (no remount/flash)').toBe(true);
});
