import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Diagnostic banner verification (2026-05-27).
 *
 * The bug: morph webapp 网络断 / 加载白屏 → 用户无诊断线索.
 * Fix: replace generic "Mac is offline" with layer-specific diagnostic:
 *   (a) Service Worker fail
 *   (b) WS to relay disconnected — "❌ relay 没回应 (上次成功 Xs 前) — 检查 Clash Verge / 网络"
 *   (c) /v1/* API 4xx/5xx
 * Plus retry button. 3s grace + "reconnecting..." 3-8s preserved.
 *
 * Validation strategy (4 layers):
 *   L1: source — health.ts + main.tsx + App.tsx wiring exist
 *   L2: bundle — diagnostic strings + retry token in dist
 *   L3: runtime (offline) — page.context.setOffline(true), wait >8s,
 *       verify banner text matches WS-disconnect template + retry visible.
 *   L4: runtime (api-fail) — patch fetch to fail /v1/drafts with 500,
 *       verify banner kind=api-fail.
 */

const WEB_ROOT = resolve(__dirname, '..');
const APP_TSX = join(WEB_ROOT, 'src', 'App.tsx');
const HEALTH_TS = join(WEB_ROOT, 'src', 'lib', 'health.ts');
const MAIN_TSX = join(WEB_ROOT, 'src', 'main.tsx');
const DIST_DIR = join(WEB_ROOT, 'dist', 'assets');
const URL = process.env.MORPH_URL || 'http://localhost:3001';
import { readdirSync } from 'node:fs';

test.use({
  viewport: { width: 390, height: 844 }, // iPhone 14
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 3,
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  extraHTTPHeaders: { 'x-morph-token': 'test-token' },
});

test('L1 source: health.ts present + main.tsx wires fetch patch + App.tsx mounts BannerGate', () => {
  const health = readFileSync(HEALTH_TS, 'utf8');
  expect(health).toMatch(/export function diagnose\(\)/);
  expect(health).toMatch(/noteSWFail|noteWS|noteApiFail/);
  expect(health).toContain('ws-disconnect');
  expect(health).toContain('api-fail');
  expect(health).toContain('sw-fail');
  expect(health).toMatch(/relay 没回应/);

  const main = readFileSync(MAIN_TSX, 'utf8');
  expect(main).toMatch(/noteSWFail|noteApiFail/);
  expect(main).toMatch(/window\.fetch\s*=/);

  const app = readFileSync(APP_TSX, 'utf8');
  expect(app).toMatch(/BannerGate/);
  expect(app).toMatch(/data-testid="offline-banner"/);
  expect(app).toMatch(/data-testid="offline-banner-retry"/);
});

test('L2 bundle: production dist contains diagnostic text + retry token', () => {
  const files = readdirSync(DIST_DIR).filter((f) => f.endsWith('.js'));
  expect(files.length).toBeGreaterThan(0);
  let foundText = false;
  let foundRetry = false;
  for (const f of files) {
    const content = readFileSync(join(DIST_DIR, f), 'utf8');
    if (content.includes('relay 没回应')) foundText = true;
    if (content.includes('offline-banner-retry')) foundRetry = true;
    if (foundText && foundRetry) break;
  }
  expect(foundText).toBeTruthy();
  expect(foundRetry).toBeTruthy();
});

test('L3 runtime: offline → banner shows WS-disconnect diagnostic + retry button', async ({
  page,
  context,
}) => {
  test.setTimeout(60_000);

  // Pre-auth so App calls connect() immediately
  await page.addInitScript(() => {
    try { localStorage.setItem('morph-auth', 'test-token'); } catch {}
  });

  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(6000);

  // Sanity probe: dump health state + banner presence
  const probe = await page.evaluate(() => {
    const h = (window as any).__morphHealth;
    const banner = document.querySelector('[data-testid="offline-banner"]');
    return {
      healthState: h ? h.state() : null,
      diag: h ? h.diagnose() : null,
      bannerKind: banner?.getAttribute('data-diagnosis-kind') || null,
      bannerText: banner?.textContent?.slice(0, 100) || null,
    };
  });
  console.log('[diag-banner:L3-probe]', JSON.stringify(probe));

  // Force WS state: cut the network so socket.io disconnects
  await context.setOffline(true);

  // Wait for: 3s grace + diagnostic activation @ 8s. We give 12s buffer.
  await page.waitForSelector('[data-testid="offline-banner"]', { timeout: 15_000 });
  // Wait until the banner enters "diagnostic" state (≥8s elapsed in OfflineBanner)
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="offline-banner"]') as HTMLElement | null;
    return !!el && (el.getAttribute('data-diagnosis-kind') === 'ws-disconnect');
  }, { timeout: 15_000 });

  const banner = page.locator('[data-testid="offline-banner"]');
  const text = (await banner.textContent()) || '';
  console.log(`[diag-banner] L3 banner text: ${text.replace(/\s+/g, ' ').trim()}`);
  expect(text).toContain('relay 没回应');
  expect(text).toMatch(/上次成功 \d+s 前/);
  expect(text).toContain('Clash Verge');

  // Retry button visible + clickable
  const retry = page.locator('[data-testid="offline-banner-retry"]');
  await expect(retry).toBeVisible();

  await page.screenshot({ path: 'test-results/diag-banner-offline.png', fullPage: false });

  // Bring network back; banner should clear within reasonable time
  await context.setOffline(false);
});

test('L4 runtime: /v1/* fail → banner shows api-fail diagnostic (while WS up)', async ({ page }) => {
  test.setTimeout(60_000);

  await page.addInitScript(() => {
    try { localStorage.setItem('morph-auth', 'test-token'); } catch {}
  });

  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(4000);

  // Sanity: __morphHealth hook present (proves main.tsx wiring)
  const hookOk = await page.evaluate(() => typeof (window as any).__morphHealth?.diagnose === 'function');
  expect(hookOk).toBeTruthy();

  // Trigger a REAL /v1/drafts fetch with bad auth so relay returns 401.
  // The main.tsx-patched fetch will see non-ok response → noteApiFail() →
  // diagnose() returns api-fail (WS still up) → BannerGate mounts banner.
  // NOTE: do NOT replace window.fetch in-page — that would bypass the
  // main.tsx monkey-patch that feeds health.ts.
  const status = await page.evaluate(() => {
    return fetch('/v1/drafts', { headers: { Authorization: 'Bearer DEFINITELY-INVALID-TOKEN-XYZ' } })
      .then((r) => r.status)
      .catch(() => -1);
  });
  console.log(`[diag-banner] L4 trigger fetch status: ${status}`);
  expect(status).toBeGreaterThanOrEqual(400);

  // Probe health immediately
  const probe = await page.evaluate(() => {
    const h = (window as any).__morphHealth;
    return { diag: h.diagnose(), state: h.state() };
  });
  console.log('[diag-banner:L4-probe]', JSON.stringify(probe));

  // Wait for OfflineBanner to enter "diagnostic" state (elapsed ≥ 8s in
  // banner's internal timer). Banner mounts immediately once diagnose() is
  // non-null, but renders generic "reconnecting..." for the 3-8s window.
  await page.waitForSelector('[data-testid="offline-banner"]', { timeout: 12_000 });
  await page.waitForFunction(() => {
    const el = document.querySelector('[data-testid="offline-banner"]') as HTMLElement | null;
    return !!el && el.getAttribute('data-diagnosis-kind') === 'api-fail';
  }, { timeout: 20_000 });

  const text = (await page.locator('[data-testid="offline-banner"]').textContent()) || '';
  console.log(`[diag-banner] L4 banner text: ${text.replace(/\s+/g, ' ').trim()}`);
  expect(text).toMatch(/relay 在但 API 报错|API 报错/);

  await page.screenshot({ path: 'test-results/diag-banner-api-fail.png', fullPage: false });
});
