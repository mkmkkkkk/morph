import { test, expect } from '@playwright/test';

/**
 * 2026-05-29 — bug ③: the bottom TabBar used to UNMOUNT when the keyboard opened
 * (`{!keyboardOpen && <TabBar/>}`), so focusing the Drafts reject box / Asks reply
 * made the bottom nav vanish ("底部菜单栏被挤掉"). It is now always mounted (except
 * inside a full-screen session); #root resizes to the visual viewport so it sits
 * above the keyboard rather than being squeezed off.
 *
 * Sim: shrink the viewport on focus (fires visualViewport.resize like the iOS
 * keyboard) and assert the TabBar (Canvas/Drafts/Asks/Config) is still visible.
 */

const URL = process.env.MORPH_URL || 'http://localhost:3001';
const TOKEN = process.env.MORPH_TOKEN || 'test-token';
const FULL_H = 844, KB_H = 450;

const drafts = Array.from({ length: 6 }, (_, i) => ({ id: `drf${i}`, channel: 'x', title: `Draft ${i} to review`, body: 'tweet body text', submitted_at: '2026-05-29', tags: [] }));

test.use({ viewport: { width: 390, height: FULL_H }, hasTouch: true, isMobile: true });

test('bottom TabBar stays visible when the reject keyboard opens', async ({ page }) => {
  await page.route('**/v1/drafts', (r) => r.fulfill({ contentType: 'application/json', body: JSON.stringify({ drafts }) }));
  await page.route('**/v1/schedule', (r) => r.fulfill({ contentType: 'application/json', body: '{"scheduled":[]}' }));
  await page.route('**/v1/posted', (r) => r.fulfill({ contentType: 'application/json', body: '{"posted":[]}' }));
  await page.route('**/v1/asks', (r) => r.fulfill({ contentType: 'application/json', body: '{"asks":[]}' }));

  await page.goto(URL);
  await page.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
  await page.reload();

  const btn = page.getByRole('button', { name: 'Drafts' });
  await expect(btn).toBeVisible({ timeout: 20000 });
  const card = page.locator('[data-tab="drafts"] [data-item-id]').first();
  for (let i = 0; i < 5; i++) { await btn.click(); try { await expect(card).toBeVisible({ timeout: 6000 }); break; } catch { await page.waitForTimeout(700); } }
  await expect(card).toBeVisible({ timeout: 6000 });

  // The tab nav button is part of the TabBar; assert it stays in the DOM + visible.
  const navAsks = page.getByRole('button', { name: 'Asks' });
  await expect(navAsks).toBeVisible();

  // Open the reject box and focus it → keyboardOpen=true.
  await card.locator('button[data-action="reject"]').click();
  const field = card.locator('textarea[data-field="reject-reason"]');
  await expect(field).toBeVisible();
  await field.focus();
  await page.setViewportSize({ width: 390, height: KB_H }); // fire visualViewport resize
  await page.waitForTimeout(500);

  // TabBar must NOT have unmounted.
  await expect(navAsks, 'bottom TabBar still mounted with keyboard open').toBeVisible();
  // And it should sit within the (shrunk) visible viewport, not pushed off-screen.
  const box = await navAsks.boundingBox();
  expect(box, 'TabBar laid out').not.toBeNull();
  expect(box!.y, 'TabBar within shrunk viewport (not squeezed below the fold)').toBeLessThanOrEqual(KB_H + 1);

  await page.screenshot({ path: '/tmp/keyboard-nav-stable.png' });
});
