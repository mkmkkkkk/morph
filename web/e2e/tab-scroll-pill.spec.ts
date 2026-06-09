import { test, expect } from '@playwright/test';

/**
 * 2026-05-29 — Gemini jump-to-bottom pill in the DEFAULT-visible tab scroll
 * lists (Asks/Drafts), not buried in the toggle terminal float. Centered,
 * circular, shown only when scrolled up off the bottom; tap → smooth-scroll to
 * bottom → hides.
 */

const URL = process.env.MORPH_URL || 'http://localhost:3001';
const TOKEN = process.env.MORPH_TOKEN || 'test-token';

const manyAsks = Array.from({ length: 20 }, (_, i) => ({
  id: `ask${i}`, title: `Pending ask number ${i} — long enough to fill a card row`, detail: 'detail '.repeat(8), tag: 'test', ts_created: '2026-05-29T08:00:00Z',
}));
const manyDrafts = Array.from({ length: 20 }, (_, i) => ({
  id: `drf${i}`, channel: 'x', title: `Draft number ${i} — fills a card`, body: 'body text here', submitted_at: '2026-05-29', tags: [],
}));

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

async function openTab(page: any, label: string, stub: () => Promise<void>) {
  await stub();
  await page.goto(URL);
  await page.evaluate((t: string) => localStorage.setItem('morph-auth', t), TOKEN);
  await page.reload();
  const btn = page.getByRole('button', { name: label });
  await expect(btn).toBeVisible({ timeout: 20000 });
  const firstCard = page.locator(`[data-tab="${label.toLowerCase()}"] [data-item-id]`).first();
  for (let i = 0; i < 5; i++) {
    await btn.click();
    try { await expect(firstCard).toBeVisible({ timeout: 6000 }); return; }
    catch { await page.waitForTimeout(700); }
  }
  await expect(firstCard).toBeVisible({ timeout: 6000 });
}

test('Asks tab: pill visible on a long list, scrolls to bottom + hides', async ({ page }) => {
  await openTab(page, 'Asks', async () => {
    await page.route('**/v1/asks', (r: any) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ asks: manyAsks }) }));
    await page.route('**/v1/drafts', (r: any) => r.fulfill({ contentType: 'application/json', body: '{"drafts":[]}' }));
    await page.route('**/v1/schedule', (r: any) => r.fulfill({ contentType: 'application/json', body: '{"scheduled":[]}' }));
    await page.route('**/v1/posted', (r: any) => r.fulfill({ contentType: 'application/json', body: '{"posted":[]}' }));
  });

  // The pill is a sibling of the scroller, inside the relative tab wrapper.
  const pill = page.locator('[data-tab="asks"] ~ [data-testid="scroll-to-bottom"]');
  await expect(pill).toBeVisible({ timeout: 8000 }); // long list at top = not at bottom
  await page.waitForTimeout(300); // let the enter (scale) animation settle before measuring
  // It's centered & circular (~44px).
  const box = await pill.boundingBox();
  expect(box!.width).toBeGreaterThanOrEqual(40);
  expect(box!.height).toBeGreaterThanOrEqual(40);
  expect(Math.abs((box!.x + box!.width / 2) - 195)).toBeLessThan(6); // centered on 390px

  await pill.click();
  await page.waitForTimeout(900); // smooth scroll
  const scrolled = await page.evaluate(() => { const el = document.querySelector('[data-tab="asks"]') as HTMLElement; return el.scrollTop; });
  expect(scrolled, 'tapping pill scrolls toward bottom').toBeGreaterThan(0);
  await expect(pill).toHaveCount(0); // hidden once at bottom
});

test('Drafts tab: pill visible on a long list, scrolls to bottom + hides', async ({ page }) => {
  await openTab(page, 'Drafts', async () => {
    await page.route('**/v1/drafts', (r: any) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ drafts: manyDrafts }) }));
    await page.route('**/v1/schedule', (r: any) => r.fulfill({ contentType: 'application/json', body: '{"scheduled":[]}' }));
    await page.route('**/v1/posted', (r: any) => r.fulfill({ contentType: 'application/json', body: '{"posted":[]}' }));
    await page.route('**/v1/asks', (r: any) => r.fulfill({ contentType: 'application/json', body: '{"asks":[]}' }));
  });

  const pill = page.locator('[data-tab="drafts"] ~ [data-testid="scroll-to-bottom"]');
  await expect(pill).toBeVisible({ timeout: 8000 });
  await pill.click();
  await page.waitForTimeout(900);
  const scrolled = await page.evaluate(() => { const el = document.querySelector('[data-tab="drafts"]') as HTMLElement; return el.scrollTop; });
  expect(scrolled).toBeGreaterThan(0);
  await expect(pill).toHaveCount(0);
});
