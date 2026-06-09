import { test } from '@playwright/test';

const TOKEN = process.env.MORPH_TOKEN || 'test-token';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';

test('perf realistic mobile — slow-4g + fast-4g', async ({ browser }) => {
  test.setTimeout(180000);

  const profiles = [
    { label: 'slow-4g', downKBs: 400, upKBs: 400, latencyMs: 400 },
    { label: 'fast-4g', downKBs: 2000, upKBs: 750, latencyMs: 170 },
  ];

  for (const p of profiles) {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent: IPHONE_UA,
      deviceScaleFactor: 3,
      isMobile: true,
      hasTouch: true,
      serviceWorkers: 'block',
    });
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      downloadThroughput: (p.downKBs * 1024),
      uploadThroughput: (p.upKBs * 1024),
      latency: p.latencyMs,
    });

    const reqs: any[] = [];
    page.on('response', (r) => {
      reqs.push({
        url: r.url(),
        status: r.status(),
        cfCacheStatus: r.headers()['cf-cache-status'] || '',
        cfRay: r.headers()['cf-ray'] || '',
      });
    });

    const t0 = Date.now();
    await page.goto('/', { waitUntil: 'load', timeout: 120000 });
    const loadMs = Date.now() - t0;

    const perf = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0] as any;
      const paints = performance.getEntriesByType('paint');
      const resources = performance.getEntriesByType('resource') as any[];
      return {
        domContentLoadedEnd: Math.round(nav?.domContentLoadedEventEnd ?? 0),
        loadEventEnd: Math.round(nav?.loadEventEnd ?? 0),
        responseStart: Math.round(nav?.responseStart ?? 0),
        paints: paints.map((pt: any) => ({ name: pt.name, start: Math.round(pt.startTime) })),
        bundle: resources.filter((r: any) => r.name.includes('/assets/')).map((r: any) => ({
          file: r.name.split('/').pop(),
          start: Math.round(r.startTime),
          duration: Math.round(r.duration),
          transferSize: r.transferSize,
          encoded: r.encodedBodySize,
        })),
      };
    });

    const cfCounts: Record<string, number> = {};
    for (const r of reqs) {
      const s = r.cfCacheStatus || 'NONE';
      cfCounts[s] = (cfCounts[s] || 0) + 1;
    }
    const cfRay = reqs.find(r => r.cfRay)?.cfRay || 'N/A';

    console.log(`=====${p.label}=====`);
    console.log(JSON.stringify({ loadMs, perf, cfCounts, cfRay, requestCount: reqs.length }, null, 2));

    await ctx.close();
  }
});
