import { test, expect } from '@playwright/test';

const URL = 'http://localhost:3001';
const TOKEN = 'test-token';
const PANE_PRIMARY = 'ttys018';  // The Nerve
const PANE_FALLBACKS = ['ttys019', 'ttys022', 'ttys034', 'ttys037', 'ttys021', 'ttys012', 'ttys013', 'ttys014', 'ttys015'];

test.use({
  viewport: { width: 414, height: 896 },
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 3,
  userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  extraHTTPHeaders: { 'x-morph-token': TOKEN },
});

async function tapPane(page: any, ttyId: string) {
  const label = page.locator(`text=${ttyId}`).first();
  await expect(label).toBeVisible({ timeout: 10000 });
  const handle = await label.elementHandle();
  const clickable = await handle.evaluateHandle((node: any) => {
    let n = node;
    for (let i = 0; i < 10 && n; i++) {
      const cs = window.getComputedStyle(n);
      if (cs.cursor === 'pointer') return n;
      n = n.parentElement;
    }
    return node;
  });
  const box = await (clickable.asElement() as any)?.boundingBox?.();
  if (!box) throw new Error(`no box for ${ttyId}`);
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(3500);
}

async function findTUIInScroller(page: any) {
  // Scroll from top to bottom of main message scroller in 8 steps, collect TUI hits per step
  const scrollerH = await page.evaluate(() => {
    const scrollers = Array.from(document.querySelectorAll('div')).filter((d: any) => {
      const cs = window.getComputedStyle(d);
      return (cs.overflowY === 'scroll' || cs.overflowY === 'auto') && d.scrollHeight > d.clientHeight + 20;
    });
    const main = scrollers.sort((a: any, b: any) => b.getBoundingClientRect().height - a.getBoundingClientRect().height)[0];
    if (!main) return { total: 0, client: 0 };
    return { total: (main as any).scrollHeight, client: (main as any).clientHeight };
  });
  // Scroll to top
  await page.evaluate(() => {
    const scrollers = Array.from(document.querySelectorAll('div')).filter((d: any) => {
      const cs = window.getComputedStyle(d);
      return (cs.overflowY === 'scroll' || cs.overflowY === 'auto') && d.scrollHeight > d.clientHeight + 20;
    });
    const main = scrollers.sort((a: any, b: any) => b.getBoundingClientRect().height - a.getBoundingClientRect().height)[0];
    if (main) (main as HTMLElement).scrollTop = 0;
  });
  await page.waitForTimeout(500);

  const allHits: any[] = [];
  const steps = 8;
  for (let s = 0; s < steps; s++) {
    const hits = await page.evaluate(() => {
      const re = /[\u2500-\u257F]/;
      const out: any[] = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
      let n: any;
      const vw = window.innerWidth;
      while ((n = walker.nextNode())) {
        const txt = n.textContent || '';
        if (re.test(txt)) {
          const el = n.parentElement;
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.bottom < 0 || r.top > window.innerHeight) continue;  // only in-viewport
          out.push({
            snippet: txt.slice(0, 120),
            scrollW: el.scrollWidth,
            rectW: Math.round(r.width),
            overflowsViewport: el.scrollWidth > vw + 2,
            rectTop: Math.round(r.top),
          });
        }
      }
      return out;
    });
    allHits.push({ step: s, hits });
    if (s < steps - 1) {
      await page.evaluate(() => {
        const scrollers = Array.from(document.querySelectorAll('div')).filter((d: any) => {
          const cs = window.getComputedStyle(d);
          return (cs.overflowY === 'scroll' || cs.overflowY === 'auto') && d.scrollHeight > d.clientHeight + 20;
        });
        const main = scrollers.sort((a: any, b: any) => b.getBoundingClientRect().height - a.getBoundingClientRect().height)[0];
        if (main) (main as HTMLElement).scrollTop += (main as HTMLElement).clientHeight * 0.8;
      });
      await page.waitForTimeout(500);
    }
  }
  return { scrollerH, perStep: allHits };
}

async function goBackToGrid(page: any) {
  const back = page.getByRole('button', { name: 'Back' });
  if (await back.isVisible({ timeout: 2000 }).catch(() => false)) {
    await back.click();
    await page.waitForTimeout(1500);
  }
}

test('R3A: TUI table render check', async ({ page }) => {
  test.setTimeout(300000);
  page.on('console', m => { const t = m.text(); if (!t.includes('[debug]')) console.log(`[${m.type()}] ${t.slice(0, 200)}`); });

  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.evaluate((t) => localStorage.setItem('morph-auth', t), TOKEN);
  await page.goto(URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForFunction(() => {
    const txt = document.body.innerText;
    return txt.includes('ttys018') && !txt.includes('reconnecting');
  }, { timeout: 30000 });
  await page.waitForTimeout(2000);

  const panes = [PANE_PRIMARY, ...PANE_FALLBACKS];
  const screenshotTargets: { pane: string; rectTop: number; snippet: string; scrollStep: number; overflows: boolean }[] = [];

  for (const pane of panes) {
    if (screenshotTargets.length >= 3) break;
    console.log(`=== scanning ${pane} ===`);
    await tapPane(page, pane);
    const result = await findTUIInScroller(page);
    console.log(`  scroller ${pane}: ${JSON.stringify(result.scrollerH)}`);
    for (const step of result.perStep) {
      console.log(`  step ${step.step}: ${step.hits.length} hits`);
      for (const h of step.hits.slice(0, 3)) {
        if (screenshotTargets.length >= 3) break;
        // Dedup: only add if different snippet vs already added
        if (screenshotTargets.some(t => t.snippet === h.snippet)) continue;
        screenshotTargets.push({ pane, rectTop: h.rectTop, snippet: h.snippet, scrollStep: step.step, overflows: h.overflowsViewport });
        console.log(`    +captured: "${h.snippet.replace(/\n/g, '\\n').slice(0, 60)}" overflows=${h.overflowsViewport}`);
      }
    }
    await goBackToGrid(page);
  }

  console.log(`\n=== Total captured: ${screenshotTargets.length} ===`);

  // Now take 3 screenshots — re-navigate to each pane, scroll to the target, screenshot
  for (let i = 0; i < Math.min(3, screenshotTargets.length); i++) {
    const t = screenshotTargets[i];
    console.log(`\n>> Screenshot ${i + 1}: pane=${t.pane} step=${t.scrollStep} overflows=${t.overflows}`);
    await tapPane(page, t.pane);
    // Re-find the snippet and scroll to it
    await page.evaluate(({ snippetHead, stepIdx }: any) => {
      // Scroll to top first
      const scrollers = Array.from(document.querySelectorAll('div')).filter((d: any) => {
        const cs = window.getComputedStyle(d);
        return (cs.overflowY === 'scroll' || cs.overflowY === 'auto') && d.scrollHeight > d.clientHeight + 20;
      });
      const main = scrollers.sort((a: any, b: any) => b.getBoundingClientRect().height - a.getBoundingClientRect().height)[0];
      if (!main) return;
      (main as HTMLElement).scrollTop = 0;
    }, { snippetHead: t.snippet.slice(0, 30), stepIdx: t.scrollStep });
    await page.waitForTimeout(400);
    // Scroll to step position
    for (let s = 0; s < t.scrollStep; s++) {
      await page.evaluate(() => {
        const scrollers = Array.from(document.querySelectorAll('div')).filter((d: any) => {
          const cs = window.getComputedStyle(d);
          return (cs.overflowY === 'scroll' || cs.overflowY === 'auto') && d.scrollHeight > d.clientHeight + 20;
        });
        const main = scrollers.sort((a: any, b: any) => b.getBoundingClientRect().height - a.getBoundingClientRect().height)[0];
        if (main) (main as HTMLElement).scrollTop += (main as HTMLElement).clientHeight * 0.8;
      });
      await page.waitForTimeout(300);
    }
    await page.waitForTimeout(500);
    await page.screenshot({ path: `/tmp/morph-wide-${i + 1}.png`, fullPage: false });
    console.log(`  saved /tmp/morph-wide-${i + 1}.png`);
    await goBackToGrid(page);
  }

  // Persist findings to disk so the report can include them
  await page.evaluate(() => {});
  const dump = { capturedTargets: screenshotTargets };
  console.log('R3A_DUMP=' + JSON.stringify(dump));

  // If we got 0 captures, take 3 generic screenshots of ttys018 so report has something
  if (screenshotTargets.length === 0) {
    console.log('No TUI found across all panes — falling back to ttys018 prose screenshots');
    await tapPane(page, PANE_PRIMARY);
    await page.evaluate(() => {
      const scrollers = Array.from(document.querySelectorAll('div')).filter((d: any) => {
        const cs = window.getComputedStyle(d);
        return (cs.overflowY === 'scroll' || cs.overflowY === 'auto') && d.scrollHeight > d.clientHeight + 20;
      });
      const main = scrollers.sort((a: any, b: any) => b.getBoundingClientRect().height - a.getBoundingClientRect().height)[0];
      if (main) (main as HTMLElement).scrollTop = 0;
    });
    await page.waitForTimeout(500);
    for (let i = 1; i <= 3; i++) {
      await page.screenshot({ path: `/tmp/morph-wide-${i}.png`, fullPage: false });
      await page.evaluate(() => {
        const scrollers = Array.from(document.querySelectorAll('div')).filter((d: any) => {
          const cs = window.getComputedStyle(d);
          return (cs.overflowY === 'scroll' || cs.overflowY === 'auto') && d.scrollHeight > d.clientHeight + 20;
        });
        const main = scrollers.sort((a: any, b: any) => b.getBoundingClientRect().height - a.getBoundingClientRect().height)[0];
        if (main) (main as HTMLElement).scrollTop += (main as HTMLElement).clientHeight * 0.8;
      });
      await page.waitForTimeout(400);
    }
  }
});
