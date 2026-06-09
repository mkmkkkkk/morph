import { test, expect } from '@playwright/test';

/**
 * Background-refresh UX (2026-05-29):
 *  - AsksTab + DraftsTab refetch on PWA foreground resume (visibilitychange→visible)
 *  - "updated Xs ago" indicator
 *  - pull-to-refresh on mobile (touch)
 *
 * Hits the live relay; /v1 routes are stubbed empty so assertions are
 * deterministic regardless of real queue contents. Refetch is measured by
 * counting actual network requests (page.on('request')).
 */

const URL = process.env.MORPH_URL || 'http://localhost:3001';
const TOKEN = process.env.MORPH_TOKEN || 'test-token';

async function stubEmpty(page: any) {
  await page.route('**/v1/asks', (r: any) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ asks: [] }) }));
  await page.route('**/v1/drafts', (r: any) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ drafts: [] }) }));
  await page.route('**/v1/schedule', (r: any) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ scheduled: [] }) }));
}

async function bootTab(page: any, tabName: string) {
  await page.goto(URL);
  await page.evaluate((t: string) => localStorage.setItem('morph-auth', t), TOKEN);
  await page.reload();
  const btn = page.getByRole('button', { name: tabName });
  await expect(btn).toBeVisible({ timeout: 15000 });
  await btn.click();
}

async function foreground(page: any) {
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

test('AsksTab: foreground resume refetches + shows last-updated', async ({ page }) => {
  const reqs: string[] = [];
  page.on('request', r => { if (r.url().includes('/v1/asks')) reqs.push(r.url()); });
  await stubEmpty(page);
  await bootTab(page, 'Asks');

  const tab = page.locator('[data-tab="asks"]');
  await expect(tab).toBeVisible();
  await expect(tab.locator('[data-testid="last-updated"]')).toBeVisible({ timeout: 10000 });

  await page.waitForTimeout(1200);
  const before = reqs.length;
  await foreground(page);
  await page.waitForTimeout(1000); // under the 10s background poll
  expect(reqs.length, 'visibilitychange→visible must refetch /v1/asks').toBeGreaterThan(before);
});

test('DraftsTab: foreground resume refetches + shows last-updated', async ({ page }) => {
  const reqs: string[] = [];
  page.on('request', r => { if (r.url().includes('/v1/drafts')) reqs.push(r.url()); });
  await stubEmpty(page);
  await bootTab(page, 'Drafts');

  const tab = page.locator('[data-tab="drafts"]');
  await expect(tab).toBeVisible();
  await expect(tab.locator('[data-testid="last-updated"]')).toBeVisible({ timeout: 10000 });

  await page.waitForTimeout(1200);
  const before = reqs.length;
  await foreground(page);
  await page.waitForTimeout(1000);
  expect(reqs.length, 'visibilitychange→visible must refetch /v1/drafts').toBeGreaterThan(before);
});

test('AsksTab: pull-to-refresh gesture refetches', async ({ browser }) => {
  const ctx = await browser.newContext({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const reqs: string[] = [];
  page.on('request', r => { if (r.url().includes('/v1/asks')) reqs.push(r.url()); });
  await stubEmpty(page);
  await bootTab(page, 'Asks');
  const tab = page.locator('[data-tab="asks"]');
  await expect(tab).toBeVisible();

  await page.waitForTimeout(1200);
  const before = reqs.length;
  // Dispatch a real touch drag from the top, past the 64px threshold.
  await page.evaluate(() => {
    const el = document.querySelector('[data-tab="asks"]') as HTMLElement;
    el.scrollTop = 0;
    const x = el.getBoundingClientRect().left + el.clientWidth / 2;
    const y0 = el.getBoundingClientRect().top + 10;
    const mkTouch = (cy: number) => new Touch({ identifier: 1, target: el, clientX: x, clientY: cy });
    el.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [mkTouch(y0)] }));
    el.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, cancelable: true, touches: [mkTouch(y0 + 160)] }));
    el.dispatchEvent(new TouchEvent('touchend', { bubbles: true, cancelable: true, touches: [] }));
  });
  await page.waitForTimeout(1000);
  expect(reqs.length, 'pull past threshold must refetch /v1/asks').toBeGreaterThan(before);
  await ctx.close();
});
