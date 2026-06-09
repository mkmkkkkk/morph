import { test, expect } from '@playwright/test';

const TOKEN = process.env.MORPH_TOKEN || 'test-token';
const FENCE_ID = 'tweet-232-A';

test.describe('Canvas tab — morph-component render', () => {
  test('verify morph-component:tweet-232-A renders with Approve/Reject buttons', async ({ page }) => {
    page.on('console', m => console.log(`[browser:${m.type()}]`, m.text()));
    page.on('pageerror', e => console.log('[pageerror]', e.message));

    await page.goto('/');
    await page.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
    await page.reload();
    await page.waitForTimeout(8000);

    await page.screenshot({ path: '/tmp/canvas-1-initial.png', fullPage: true });

    // Click Canvas tab (id='canvas')
    const canvasTab = page.locator('text=Canvas').first();
    const canvasTabVisible = await canvasTab.isVisible({ timeout: 5000 }).catch(() => false);
    console.log(`[test] Canvas tab visible: ${canvasTabVisible}`);
    if (canvasTabVisible) {
      await canvasTab.click();
      await page.waitForTimeout(2000);
    }
    await page.screenshot({ path: '/tmp/canvas-2-after-tab-click.png', fullPage: true });

    // Search the entire body for the fence string and ID
    const bodyText = await page.textContent('body') || '';
    const hasFenceMarker = bodyText.includes('morph-component:' + FENCE_ID) || bodyText.includes(FENCE_ID);
    const hasApprove = /\bApprove\b/i.test(bodyText);
    const hasReject = /\bReject\b/i.test(bodyText);
    console.log(`[test] body contains 'morph-component:${FENCE_ID}' or '${FENCE_ID}': ${hasFenceMarker}`);
    console.log(`[test] body contains 'Approve': ${hasApprove}`);
    console.log(`[test] body contains 'Reject': ${hasReject}`);

    // Look for the actual rendered component element
    const componentEl = page.locator(`#${FENCE_ID}, [id="${FENCE_ID}"], .morph-component`);
    const componentCount = await componentEl.count();
    console.log(`[test] .morph-component / #${FENCE_ID} element count: ${componentCount}`);

    // Look for any iframe (the canvas may render inside an iframe)
    const iframeCount = await page.locator('iframe').count();
    console.log(`[test] iframe count: ${iframeCount}`);
    if (iframeCount > 0) {
      const frames = page.frames();
      for (const f of frames) {
        try {
          const ftext = await f.evaluate(() => document.body?.innerText || '').catch(() => '');
          if (ftext.includes(FENCE_ID) || ftext.includes('morph-component')) {
            console.log(`[test] iframe (${f.url()}) text snippet: ${ftext.slice(0, 500)}`);
          }
        } catch {}
      }
    }

    // Dump structural DOM info — tabs, recent chat messages
    const domSnapshot = await page.evaluate((id) => {
      const out: any = {};
      out.title = document.title;
      out.url = location.href;
      out.tabButtons = Array.from(document.querySelectorAll('[role="tab"], button')).map(b => (b.textContent || '').trim()).filter(s => s.length > 0 && s.length < 40).slice(0, 30);
      // Look for code blocks
      out.preCount = document.querySelectorAll('pre').length;
      out.codeCount = document.querySelectorAll('code').length;
      out.firstPreSnippets = Array.from(document.querySelectorAll('pre')).slice(0, 5).map(p => (p.textContent || '').slice(0, 200));
      // morph-component-related
      out.morphComponentEls = document.querySelectorAll('.morph-component').length;
      out.byId = !!document.getElementById(id);
      // Recent chat / message containers
      out.messageEls = document.querySelectorAll('[class*="message" i], [class*="chat" i]').length;
      return out;
    }, FENCE_ID);
    console.log('[test] DOM snapshot:', JSON.stringify(domSnapshot, null, 2));

    await page.screenshot({ path: '/tmp/canvas-3-final.png', fullPage: true });

    // Test verdict — render succeeded only if component element exists OR Approve+Reject both present
    const renderSucceeded = (componentCount > 0) || (hasFenceMarker && hasApprove && hasReject);
    console.log(`[test] RENDER ${renderSucceeded ? 'SUCCESS' : 'FAIL'}`);
    expect(renderSucceeded, `morph-component:${FENCE_ID} did not render with Approve/Reject buttons. See /tmp/canvas-*.png for visual evidence.`).toBe(true);
  });
});
