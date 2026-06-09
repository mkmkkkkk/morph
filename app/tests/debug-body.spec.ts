import { test } from '@playwright/test';

test('dump body innerHTML and interactive elements', async ({ page }) => {
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(5000);

  // Get body HTML
  const bodyHtml = await page.locator('body').innerHTML();
  console.log('BODY HTML (first 5000):\n', bodyHtml.slice(0, 5000));

  // All interactive elements
  const inputs = await page.locator('input').all();
  console.log(`Found ${inputs.length} inputs`);
  for (const input of inputs) {
    const type = await input.getAttribute('type');
    const placeholder = await input.getAttribute('placeholder');
    const value = await input.inputValue().catch(() => '');
    console.log(`  input: type=${type} placeholder="${placeholder}" value="${value}"`);
  }

  const buttons = await page.locator('button, [role="button"], [data-testid]').all();
  console.log(`Found ${buttons.length} buttons/interactive`);
  for (let i = 0; i < buttons.length; i++) {
    const text = await buttons[i].innerText().catch(() => '');
    const tag = await buttons[i].evaluate(el => el.tagName);
    const role = await buttons[i].getAttribute('role');
    console.log(`  btn${i}: <${tag}> role="${role}" text="${text.trim().slice(0, 50)}"`);
  }

  // Try entering password and clicking Enter
  const passwordInput = page.locator('input[type="password"], input[placeholder*="assword" i]').first();
  if (await passwordInput.count() > 0) {
    console.log('Found password field — filling...');
    await passwordInput.fill('test-token');
    await page.locator('text=Enter').click();
    await page.waitForTimeout(3000);
    await page.screenshot({ path: '/tmp/morph-after-login.png' });
    const afterText = await page.locator('body').innerText();
    console.log('After login:', afterText.slice(0, 500));
  } else {
    // Maybe it's just a text input, not type=password
    const anyInput = page.locator('input').first();
    if (await anyInput.count() > 0) {
      console.log('Found input — filling with test-token...');
      await anyInput.fill('test-token');
      const enterBtn = page.locator('text=Enter');
      if (await enterBtn.count() > 0) {
        await enterBtn.click();
        await page.waitForTimeout(3000);
        await page.screenshot({ path: '/tmp/morph-after-login.png' });
        const afterText = await page.locator('body').innerText();
        console.log('After login:', afterText.slice(0, 500));
      }
    }
  }
});
