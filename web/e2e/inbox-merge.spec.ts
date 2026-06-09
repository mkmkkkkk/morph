import { test, expect } from '@playwright/test';

// Drafts + Asks merged into ONE "Inbox" tab/list. This proves a single tab shows
// BOTH an ask (answerable) and a draft (Approve/Reject), and both actions fire to
// their respective endpoints. Live asks/drafts are empty, so we mock the two data
// sources (they stay independent — separate endpoints).
const TOKEN = process.env.MORPH_TOKEN || 'test-token';

test.describe('Unified Inbox (Asks + Drafts)', () => {
  test('one tab shows an answerable ask AND an Approve/Reject draft; both effective', async ({ page }) => {
    page.on('pageerror', (e) => console.log('[pageerror]', e.message));

    let replyPosted = false;
    let approvePosted = false;

    await page.route('**/v1/asks', (r) => r.fulfill({ json: { asks: [{ id: 'ask-1', title: 'INBOX TEST QUESTION?', ts_created: '2026-05-31T09:00:00Z' }] } }));
    await page.route('**/v1/asks/ask-1/reply', (r) => { replyPosted = true; r.fulfill({ json: { ok: true } }); });
    await page.route('**/v1/drafts', (r) => r.fulfill({ json: { drafts: [{ id: 'draft-1', channel: 'x', title: 'INBOX TEST DRAFT', body: 'hello world' }] } }));
    await page.route('**/v1/drafts/draft-1/approve', (r) => { approvePosted = true; r.fulfill({ json: { ok: true } }); });
    await page.route('**/v1/schedule', (r) => r.fulfill({ json: { scheduled: [] } }));
    await page.route('**/v1/posted', (r) => r.fulfill({ json: { posted: [] } }));

    await page.addInitScript((t) => localStorage.setItem('morph-auth', t as string), TOKEN);
    await page.goto('/');
    await page.waitForTimeout(1000);

    // ── Tab bar: a single "Inbox" entry (no separate Drafts/Asks) ──
    await expect(page.locator('button', { hasText: /^Inbox$/ })).toHaveCount(1);
    expect(await page.locator('button', { hasText: /^Drafts$/ }).count()).toBe(0);
    expect(await page.locator('button', { hasText: /^Asks$/ }).count()).toBe(0);

    await page.locator('button', { hasText: /^Inbox$/ }).first().click();
    await page.waitForSelector('[data-tab="inbox"]', { timeout: 10000 });

    // ── Both item types live in the ONE inbox scroller ──
    const inbox = page.locator('[data-tab="inbox"]');
    const askCard = inbox.locator('[data-item-id="ask-1"]');
    const draftCard = inbox.locator('[data-item-id="draft-1"]');
    await expect(askCard).toBeVisible();
    await expect(draftCard).toBeVisible();
    // ask → answer box; draft → Approve/Reject
    await expect(askCard.locator('textarea[data-field="answer"]')).toBeVisible();
    await expect(askCard.locator('[data-action="reply"]')).toBeVisible();
    await expect(draftCard.locator('[data-action="approve"]')).toBeVisible();
    await expect(draftCard.locator('[data-action="reject"]')).toBeVisible();

    await page.screenshot({ path: '/tmp/inbox-merge.png' });

    // ── Ask answer is effective ──
    await askCard.locator('textarea[data-field="answer"]').fill('my answer');
    await askCard.locator('[data-action="reply"]').click();
    await expect.poll(() => replyPosted, { timeout: 8000 }).toBe(true);
    console.log('[test] ask reply posted ✅');

    // ── Draft approve is effective ──
    await draftCard.locator('[data-action="approve"]').click();
    await expect.poll(() => approvePosted, { timeout: 8000 }).toBe(true);
    console.log('[test] draft approve posted ✅');
  });
});
