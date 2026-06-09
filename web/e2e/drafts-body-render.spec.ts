import { test, expect } from '@playwright/test';

const TOKEN = process.env.MORPH_TOKEN || 'test-token';

test('Drafts tab renders body + target inside pending cards', async ({ page }) => {
  page.on('console', m => console.log(`[browser:${m.type()}]`, m.text()));
  page.on('pageerror', e => console.log('[pageerror]', e.message));

  await page.goto('/');
  await page.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
  await page.reload();
  await page.waitForTimeout(5000);

  // Drafts tab
  await page.locator('button', { hasText: /^Drafts$/ }).first().click();
  await page.waitForTimeout(6000);

  // Debug — what's in the DOM
  const debugInfo = await page.evaluate(() => ({
    tabHeader: document.querySelector('div[data-tab="drafts"] span')?.textContent || '(no tab div)',
    statusAttrs: Array.from(document.querySelectorAll('[data-status]')).map(e => (e as HTMLElement).dataset.status),
    itemIds: Array.from(document.querySelectorAll('[data-item-id]')).slice(0, 8).map(e => (e as HTMLElement).dataset.itemId),
    bundleHash: (Array.from(document.scripts).find(s => s.src.includes('/assets/')) as HTMLScriptElement | undefined)?.src.split('/').pop(),
  }));
  console.log('[debug]', JSON.stringify(debugInfo));

  // Pending cards visible
  const pendingCards = page.locator('div[data-tab="drafts"] div[data-status="pending"]');
  const count = await pendingCards.count();
  console.log(`[test] pending cards: ${count}`);
  expect(count, 'pending cards must be rendered').toBeGreaterThanOrEqual(1);

  // Each pending card must have a <pre data-field="body"> with non-empty text
  let withBody = 0;
  let withTarget = 0;
  for (let i = 0; i < count; i++) {
    const card = pendingCards.nth(i);
    const id = await card.getAttribute('data-item-id');
    const body = card.locator('pre[data-field="body"]');
    const hasBody = await body.count() > 0 ? (await body.first().textContent() || '').trim() : '';
    const pillTexts = await card.locator('span').allTextContents();
    const target = pillTexts.find(t => t.startsWith('→ ')) || '';
    if (hasBody) withBody += 1;
    if (target) withTarget += 1;
    console.log(`  ${id}: body=${hasBody.length} chars, target=${target}`);
  }
  expect(withBody, 'all pending cards must show body').toBe(count);
  expect(withTarget, 'at least one card has a target').toBeGreaterThanOrEqual(1);

  // Approve/Reject buttons still present + neutral colors preserved
  const firstCard = pendingCards.first();
  const approveBtn = firstCard.locator('button[data-action="approve"]');
  const rejectBtn = firstCard.locator('button[data-action="reject"]');
  await expect(approveBtn).toBeVisible();
  await expect(rejectBtn).toBeVisible();
  const approveStyle = await approveBtn.evaluate(el => {
    const cs = getComputedStyle(el);
    return { color: cs.color, backgroundColor: cs.backgroundColor, borderColor: cs.borderColor };
  });
  console.log('[test] approve btn style:', approveStyle);
  // Neutral check — text must NOT be the old green #22c55e
  expect(approveStyle.color).not.toBe('rgb(34, 197, 94)');

  await page.screenshot({ path: '/tmp/drafts-body-render.png', fullPage: true });
  console.log('[test] BODY RENDER PASS');
});
