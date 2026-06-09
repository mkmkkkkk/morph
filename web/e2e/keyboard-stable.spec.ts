import { test, expect } from '@playwright/test';

/**
 * 2026-05-29 — iOS keyboard stability for the approval inputs (Asks reply +
 * Drafts reject reason). Opening the keyboard used to make the cards/inputs
 * "run around" and the field slide under the keyboard. useKeyboardPin now holds
 * the focused field a steady ~24px above the keyboard via visualViewport.
 *
 * The soft keyboard is simulated by shrinking the viewport after focus (this
 * fires visualViewport 'resize', exactly like iOS), then asserting the focused
 * field stays fully visible above the (now shorter) viewport and is typeable.
 */

const URL = process.env.MORPH_URL || 'http://localhost:3001';
const TOKEN = process.env.MORPH_TOKEN || 'test-token';
const FULL_H = 844, KB_H = 450; // ~394px keyboard

const asks = Array.from({ length: 8 }, (_, i) => ({ id: `ask${i}`, title: `Pending ask ${i} that fills a card row nicely`, detail: 'detail line one\ndetail line two', tag: 'test', ts_created: '2026-05-29T08:00:00Z' }));
const drafts = Array.from({ length: 8 }, (_, i) => ({ id: `drf${i}`, channel: 'x', title: `Draft ${i} to review`, body: 'tweet body text', submitted_at: '2026-05-29', tags: [] }));

test.use({ viewport: { width: 390, height: FULL_H }, hasTouch: true, isMobile: true });

async function openTab(page: any, label: string, routes: () => Promise<void>) {
  await routes();
  await page.goto(URL);
  await page.evaluate((t: string) => localStorage.setItem('morph-auth', t), TOKEN);
  await page.reload();
  const btn = page.getByRole('button', { name: label });
  await expect(btn).toBeVisible({ timeout: 20000 });
  const card = page.locator(`[data-tab="${label.toLowerCase()}"] [data-item-id]`).first();
  for (let i = 0; i < 5; i++) { await btn.click(); try { await expect(card).toBeVisible({ timeout: 6000 }); return; } catch { await page.waitForTimeout(700); } }
  await expect(card).toBeVisible({ timeout: 6000 });
}

// Focus a field, simulate the keyboard, and assert it is pinned visibly above it.
async function assertPinned(page: any, field: any) {
  await field.scrollIntoViewIfNeeded();
  await field.focus();
  await page.waitForTimeout(150);
  // Simulate the soft keyboard: shrink the viewport → fires visualViewport resize.
  await page.setViewportSize({ width: 390, height: KB_H });
  await page.waitForTimeout(600); // let the pin (rAF + settle timers) run
  const box = await field.boundingBox();
  expect(box, 'field still laid out').not.toBeNull();
  // Fully visible above the keyboard line (the shrunk viewport bottom).
  expect(box!.y, 'field not scrolled off the top').toBeGreaterThan(0);
  expect(box!.y + box!.height, 'field bottom must sit above the keyboard').toBeLessThanOrEqual(KB_H + 1);
  // And it's typeable (stable enough to interact).
  await field.fill('verify-stable');
  await expect(field).toHaveValue('verify-stable');
}

test('Asks reply textarea stays pinned above the keyboard', async ({ page }) => {
  await openTab(page, 'Asks', async () => {
    await page.route('**/v1/asks', (r: any) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ asks }) }));
    await page.route('**/v1/drafts', (r: any) => r.fulfill({ contentType: 'application/json', body: '{"drafts":[]}' }));
    await page.route('**/v1/schedule', (r: any) => r.fulfill({ contentType: 'application/json', body: '{"scheduled":[]}' }));
    await page.route('**/v1/posted', (r: any) => r.fulfill({ contentType: 'application/json', body: '{"posted":[]}' }));
  });
  // Use the LAST card's textarea (worst case — nearest the bottom/keyboard).
  const field = page.locator('[data-tab="asks"] textarea[data-field="answer"]').last();
  await assertPinned(page, field);
  await page.screenshot({ path: '/tmp/keyboard-fix.png' });
});

test('Drafts reject reason box stays pinned above the keyboard', async ({ page }) => {
  await openTab(page, 'Drafts', async () => {
    await page.route('**/v1/drafts', (r: any) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ drafts }) }));
    await page.route('**/v1/schedule', (r: any) => r.fulfill({ contentType: 'application/json', body: '{"scheduled":[]}' }));
    await page.route('**/v1/posted', (r: any) => r.fulfill({ contentType: 'application/json', body: '{"posted":[]}' }));
    await page.route('**/v1/asks', (r: any) => r.fulfill({ contentType: 'application/json', body: '{"asks":[]}' }));
  });
  // Open the reject box on the LAST draft card (worst case).
  const lastCard = page.locator('[data-tab="drafts"] [data-item-id]').last();
  await lastCard.locator('button[data-action="reject"]').click();
  const field = lastCard.locator('textarea[data-field="reject-reason"]');
  await expect(field).toBeVisible();
  await assertPinned(page, field);
});
