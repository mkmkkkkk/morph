import { test, expect } from '@playwright/test';

const TOKEN = process.env.MORPH_TOKEN || 'test-token';

test('Drafts tab Posted region renders body + target on posted cards', async ({ page }) => {
  page.on('console', m => console.log(`[browser:${m.type()}]`, m.text()));
  page.on('pageerror', e => console.log('[pageerror]', e.message));

  await page.goto('/');
  await page.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
  await page.reload();
  await page.waitForTimeout(5000);

  // Click Drafts tab
  await page.locator('button', { hasText: /^Drafts$/ }).first().click();
  await page.waitForTimeout(2500);

  // Expand Posted collapsible
  const toggle = page.locator('button[data-toggle="posted"]').first();
  await expect(toggle).toBeVisible({ timeout: 8000 });
  await toggle.click();
  await page.waitForTimeout(4000); // wait for /v1/posted + render

  const region = page.locator('div[data-region="posted-list"]').first();
  await expect(region).toBeVisible({ timeout: 5000 });

  const postedCards = region.locator('div[data-status="published"]');
  const count = await postedCards.count();
  console.log(`[test] posted cards: ${count}`);
  expect(count, 'at least one posted card must render').toBeGreaterThanOrEqual(1);

  let withBody = 0;
  let withTarget = 0;
  for (let i = 0; i < Math.min(count, 5); i++) {
    const card = postedCards.nth(i);
    const id = await card.getAttribute('data-item-id');
    const body = await card.locator('pre[data-field="body"]').count() > 0
      ? (await card.locator('pre[data-field="body"]').first().textContent() || '').trim()
      : '';
    const pillTexts = await card.locator('span').allTextContents();
    const target = pillTexts.find(t => t.startsWith('→ ')) || '';
    if (body) withBody += 1;
    if (target) withTarget += 1;
    console.log(`  ${id}: body=${body.length} chars, target=${target}`);
  }
  expect(withBody, 'at least one posted card must show body').toBeGreaterThanOrEqual(1);
  expect(withTarget, 'at least one posted card must show target').toBeGreaterThanOrEqual(1);

  await page.screenshot({ path: '/tmp/posted-body-render.png', fullPage: true });
  console.log('[test] POSTED BODY RENDER PASS');
});
