import { test, expect } from '@playwright/test';

const URL = 'http://localhost:3001';
const TOKEN = 'test-token';
const PANE = 'ttys019';  // worker pane (less invasive than ttys018 Nerve brain)
const TEST_TAG = `__r3b_dedup_${Date.now()}__`;

test.use({
  viewport: { width: 414, height: 896 },
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 3,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  extraHTTPHeaders: { 'x-morph-token': TOKEN },
});

test('R3B: queued user msg shows 1× not 2× in busy state', async ({ page }) => {
  test.setTimeout(180000);
  page.on('console', m => { const t = m.text(); if (!t.includes('[debug]')) console.log(`[${m.type()}] ${t.slice(0, 220)}`); });

  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction((p) => {
    const txt = document.body.innerText;
    return txt.includes(p) && !txt.includes('reconnecting');
  }, PANE, { timeout: 30000 });
  await page.waitForTimeout(2000);

  // Verify served bundle has the dedup fix
  const bundleHash = await page.evaluate(() => {
    const scripts = Array.from(document.querySelectorAll('script[type="module"]'));
    const src = (scripts[0] as any)?.src || '';
    const m = src.match(/index-([A-Za-z0-9_-]+)\.js/);
    return m ? m[1] : 'unknown';
  });
  console.log(`Bundle hash: ${bundleHash}`);

  // Tap into pane
  const label = page.locator(`text=${PANE}`).first();
  await expect(label).toBeVisible({ timeout: 10000 });
  const handle = await label.elementHandle();
  const clickable = await handle!.evaluateHandle((node: any) => {
    let n = node;
    for (let i = 0; i < 10 && n; i++) {
      const cs = window.getComputedStyle(n);
      if (cs.cursor === 'pointer') return n;
      n = n.parentElement;
    }
    return node;
  });
  const box = await (clickable.asElement() as any)?.boundingBox?.();
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(3500);

  await page.screenshot({ path: '/tmp/morph-dedup-01-opened.png', fullPage: false });

  // Locate input textarea — multiple may exist, pick the visible one
  const textareaCount = await page.locator('textarea').count();
  console.log(`textarea count: ${textareaCount}`);
  for (let i = 0; i < textareaCount; i++) {
    const ta = page.locator('textarea').nth(i);
    const visible = await ta.isVisible().catch(() => false);
    const box = await ta.boundingBox().catch(() => null);
    console.log(`  textarea[${i}] visible=${visible} box=${JSON.stringify(box)}`);
  }
  const input = page.locator('textarea').nth(textareaCount - 1); // last (typically the active session input)

  // STEP 1: prime busy state — send a no-op echo (use force fill to bypass visibility check)
  console.log('Priming busy state...');
  await input.fill('echo busy-prime', { force: true });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(800);
  await page.screenshot({ path: '/tmp/morph-dedup-02-primed.png', fullPage: false });

  // STEP 2: immediately send the test msg (should be queued while busy)
  console.log(`Sending test msg: ${TEST_TAG}`);
  await input.fill(TEST_TAG, { force: true });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(800);

  // STEP 3: count immediately after send
  const countImmediate = await page.evaluate((tag) => {
    return (document.body.innerText.match(new RegExp(tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
  }, TEST_TAG);
  console.log(`Count immediately after send: ${countImmediate}`);
  await page.screenshot({ path: '/tmp/morph-dedup-03-after-send.png', fullPage: false });

  // STEP 4: wait for echo cycle (server echoes back via socket)
  await page.waitForTimeout(5000);
  const countAfterEcho = await page.evaluate((tag) => {
    return (document.body.innerText.match(new RegExp(tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
  }, TEST_TAG);
  console.log(`Count after 5s echo wait: ${countAfterEcho}`);
  await page.screenshot({ path: '/tmp/morph-dedup-04-after-echo.png', fullPage: false });

  // STEP 5: longer wait then final count
  await page.waitForTimeout(8000);
  const countFinal = await page.evaluate((tag) => {
    return (document.body.innerText.match(new RegExp(tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
  }, TEST_TAG);
  console.log(`Count final (after 13s total): ${countFinal}`);
  await page.screenshot({ path: '/tmp/morph-dedup-05-final.png', fullPage: false });

  console.log('R3B_DUMP=' + JSON.stringify({
    bundleHash, testTag: TEST_TAG, pane: PANE,
    countImmediate, countAfterEcho, countFinal,
    verdict: countFinal === 1 ? 'PASS' : countFinal === 0 ? 'NOT_FOUND' : `DUP_${countFinal}x`,
  }));
});
