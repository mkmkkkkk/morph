import { test, expect } from '@playwright/test';

const URL = 'http://localhost:3001';
const TOKEN = 'test-token';

test.use({
  viewport: { width: 414, height: 896 },
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 3,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  extraHTTPHeaders: { 'x-morph-token': TOKEN },
});

async function bannerTextNow(page: any): Promise<string> {
  return await page.evaluate(() => {
    // Banner is fixed top, z-index 99999, text "reconnecting..." or "Mac is offline"
    const txt = document.body.innerText;
    const hasReconnecting = txt.includes('reconnecting...');
    const hasOffline = txt.includes('Mac is offline');
    return hasOffline ? 'Mac is offline' : (hasReconnecting ? 'reconnecting...' : '');
  });
}

test('R3C: PWA resume — no offline/reconnecting toast in first 3s grace', async ({ page, context }) => {
  test.setTimeout(180000);
  page.on('console', m => { const t = m.text(); if (!t.includes('[debug]')) console.log(`[${m.type()}] ${t.slice(0, 220)}`); });

  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });

  // Wait fully connected (no banner)
  await page.waitForFunction(() => {
    const txt = document.body.innerText;
    return !txt.includes('reconnecting') && !txt.includes('Mac is offline') && (txt.includes('GRID') || txt.includes('ttys'));
  }, { timeout: 30000 });
  console.log('Initial state: connected, no banner');

  // Verify bundle has fix
  const bundleHash = await page.evaluate(() => {
    const scripts = Array.from(document.querySelectorAll('script[type="module"]'));
    const m = (scripts[0] as any)?.src?.match(/index-([A-Za-z0-9_-]+)\.js/);
    return m ? m[1] : 'unknown';
  });
  console.log(`Bundle: ${bundleHash}`);

  await page.screenshot({ path: '/tmp/morph-resume-01-connected.png', fullPage: false });

  // STEP 1: simulate going offline (network down for ~5s, mimics PWA suspend losing socket)
  console.log('Going offline...');
  await context.setOffline(true);
  // Wait for socket.io to notice disconnect (heartbeat timeout) and OfflineBanner to mount
  // Then wait past my 3s grace so banner is rendering
  await page.waitForTimeout(6000);

  const bannerWhileOffline = await bannerTextNow(page);
  console.log(`After 6s offline: banner="${bannerWhileOffline}"`);
  await page.screenshot({ path: '/tmp/morph-resume-02-offline.png', fullPage: false });

  // STEP 2: simulate PWA resume — back online + visibilitychange event
  console.log('Resuming: back online + visibilitychange...');
  await context.setOffline(false);
  // Dispatch visibilitychange — triggers connection.ts:740 force-reconnect AND App.tsx:OfflineBanner elapsed reset
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });

  // STEP 3: sample at t=0, 1s, 2s, 3s after resume — banner should be empty during grace
  const t0Banner = await bannerTextNow(page);
  console.log(`t+0ms: banner="${t0Banner}"`);
  await page.screenshot({ path: '/tmp/morph-resume-03-t0.png', fullPage: false });

  await page.waitForTimeout(1000);
  const t1Banner = await bannerTextNow(page);
  console.log(`t+1s: banner="${t1Banner}"`);

  await page.waitForTimeout(1000);
  const t2Banner = await bannerTextNow(page);
  console.log(`t+2s: banner="${t2Banner}"`);
  await page.screenshot({ path: '/tmp/morph-resume-04-t2.png', fullPage: false });

  await page.waitForTimeout(900); // ~2.9s — just under 3s
  const t29Banner = await bannerTextNow(page);
  console.log(`t+2.9s: banner="${t29Banner}"`);

  // STEP 4: post-grace — banner may or may not appear depending on reconnect speed
  await page.waitForTimeout(2000); // total +5s
  const t5Banner = await bannerTextNow(page);
  console.log(`t+5s: banner="${t5Banner}"`);
  await page.screenshot({ path: '/tmp/morph-resume-05-t5.png', fullPage: false });

  // STEP 5: settle
  await page.waitForTimeout(5000); // total +10s
  const t10Banner = await bannerTextNow(page);
  console.log(`t+10s: banner="${t10Banner}"`);
  await page.screenshot({ path: '/tmp/morph-resume-06-t10.png', fullPage: false });

  const result = {
    bundleHash,
    bannerWhileOffline,  // baseline: should show "reconnecting..." or "Mac is offline" after 6s offline
    grace_t0: t0Banner, grace_t1: t1Banner, grace_t2: t2Banner, grace_t29: t29Banner,
    post_t5: t5Banner, post_t10: t10Banner,
    graceFlash: [t0Banner, t1Banner, t2Banner, t29Banner].some(b => b !== ''),
    settled: t10Banner === '',
  };
  console.log('R3C_DUMP=' + JSON.stringify(result));

  // ASSERT: no banner text within first 3s after resume
  expect(result.grace_t0).toBe('');
  expect(result.grace_t1).toBe('');
  expect(result.grace_t2).toBe('');
  expect(result.grace_t29).toBe('');
});
