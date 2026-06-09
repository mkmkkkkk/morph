import { test, expect } from '@playwright/test';

test('dump page HTML', async ({ page }) => {
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(3000);

  const html = await page.content();
  console.log('FULL HTML:\n', html.slice(0, 5000));

  await page.screenshot({ path: '/tmp/morph-debug-full.png', fullPage: true });

  // Check console errors
  const errors: string[] = [];
  page.on('console', msg => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  await page.waitForTimeout(2000);
  console.log('Console errors:', errors);
});
