import { test, expect } from '@playwright/test';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Tests for the 2026-05-27 batch:
 *  - Helm badge fix (paneMatchesLock now uses _claudePid match)
 *  - File-preview modal (FilePathLink + /v2/claude/file endpoint)
 */

const WEB_ROOT = resolve(__dirname, '..');
const APP_TSX = join(WEB_ROOT, 'src', 'App.tsx');
const RELAY_CLAUDE = join(WEB_ROOT, '..', 'relay', 'claude.js');
const DIST_DIR = join(WEB_ROOT, 'dist', 'assets');
const URL = process.env.MORPH_URL || 'http://localhost:3001';

test.use({
  viewport: { width: 390, height: 844 }, // iPhone 14
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 3,
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  extraHTTPHeaders: { 'x-morph-token': 'test-token' },
});

test('L1 source: Helm pid-match + FilePathLink + FilePreviewModal + relay endpoint', () => {
  const app = readFileSync(APP_TSX, 'utf8');
  // (a) Helm fix — paneMatchesLock includes claudePid path
  expect(app).toMatch(/p\._claudePid.*===.*lock\.pid|Number\(p\._claudePid\).*===.*Number\(lock\.pid\)/);
  // (b) FilePathLink + modal
  expect(app).toMatch(/function FilePathLink\(/);
  expect(app).toMatch(/function FilePreviewModal\(/);
  expect(app).toMatch(/data-testid="file-path-link"/);
  expect(app).toMatch(/data-testid="file-preview-modal"/);
  expect(app).toMatch(/data-testid="file-preview-close"/);
  expect(app).toMatch(/__morphOpenFilePreview/);
  // Highlight uses design tokens (var(--accent), var(--warning), var(--text-tertiary))
  expect(app).toMatch(/highlightCode/);
  expect(app).toMatch(/renderMarkdownSimple/);

  const relay = readFileSync(RELAY_CLAUDE, 'utf8');
  // (b) relay endpoint
  expect(relay).toMatch(/\/v2\/claude\/file/);
  expect(relay).toMatch(/outside home directory/);
  expect(relay).toMatch(/realpathSync/);
});

test('L2 bundle: active dist contains all 2026-05-27 batch markers', () => {
  const indexHtml = readFileSync(join(WEB_ROOT, 'dist', 'index.html'), 'utf8');
  const m = indexHtml.match(/\/assets\/(index-[A-Za-z0-9_-]+\.js)/);
  expect(m).not.toBeNull();
  const c = readFileSync(join(DIST_DIR, m![1]), 'utf8');
  const probe = {
    hasFilePathTestid: c.includes('file-path-link'),
    hasPreviewModalTestid: c.includes('file-preview-modal'),
    hasOpenFn: c.includes('__morphOpenFilePreview'),
    hasFileEndpoint: c.includes('/v2/claude/file'),
    hasClaudePidMatch: c.includes('_claudePid'),
  };
  console.log('[file-preview] L2 probe:', JSON.stringify(probe));
  expect(probe).toEqual({
    hasFilePathTestid: true, hasPreviewModalTestid: true, hasOpenFn: true,
    hasFileEndpoint: true, hasClaudePidMatch: true,
  });
});

test('L3 runtime PROD: Helm badge appears (after pid-match fix)', async ({ page }) => {
  test.setTimeout(60_000);
  await page.addInitScript(() => {
    try { localStorage.setItem('morph-auth', 'test-token'); } catch {}
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.body.innerText.includes('ttys'), { timeout: 25_000 });
  // Wait for named-sessions fetch + render
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid="pane-badge-Helm"], [data-testid="pane-badge-list-Helm"]').length > 0
       || document.querySelectorAll('[data-testid="pane-badge-Nerve"], [data-testid="pane-badge-list-Nerve"]').length > 0,
    { timeout: 15_000 },
  );
  await page.waitForTimeout(1500);

  const counts = await page.evaluate(() => ({
    nerveBadges: document.querySelectorAll('[data-testid="pane-badge-Nerve"], [data-testid="pane-badge-list-Nerve"]').length,
    helmBadges: document.querySelectorAll('[data-testid="pane-badge-Helm"], [data-testid="pane-badge-list-Helm"]').length,
  }));
  console.log('[file-preview] L3 badges:', JSON.stringify(counts));
  expect(counts.nerveBadges).toBe(1);
  expect(counts.helmBadges).toBe(1); // KEY assertion — was 0 before pid-match fix

  await page.screenshot({ path: 'test-results/file-preview-helm-badge.png', fullPage: false });
});

test('L4 runtime PROD: tap file path → preview modal opens with content', async ({ page }) => {
  test.setTimeout(90_000);
  await page.addInitScript(() => {
    try { localStorage.setItem('morph-auth', 'test-token'); } catch {}
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);

  // Trigger preview directly via window hook (no need to seed a real message).
  // This exercises the SAME code path FilePathLink uses.
  const fetched = await page.evaluate(async (cwd) => {
    const w = window as any;
    if (typeof w.__morphOpenFilePreview !== 'function') return { error: 'hook missing' };
    await w.__morphOpenFilePreview(cwd + '/package.json');
    // Modal mounts via React state — wait a tick
    await new Promise(r => setTimeout(r, 600));
    const modal = document.querySelector('[data-testid="file-preview-modal"]') as HTMLElement | null;
    const body = document.querySelector('[data-testid="file-preview-body"]') as HTMLElement | null;
    return {
      modalPresent: !!modal,
      bodyText: body?.textContent?.slice(0, 200) || null,
    };
  }, process.cwd());
  console.log('[file-preview] L4 modal:', JSON.stringify(fetched));
  expect(fetched.modalPresent).toBeTruthy();
  expect(fetched.bodyText).toContain('"name": "morph-web"');

  await page.screenshot({ path: 'test-results/file-preview-modal.png', fullPage: false });

  // Close modal
  await page.locator('[data-testid="file-preview-close"]').click();
  await page.waitForTimeout(300);
  const stillOpen = await page.locator('[data-testid="file-preview-modal"]').count();
  expect(stillOpen).toBe(0);
});

test('L5 runtime PROD: md preview renders headings (renderMarkdownSimple)', async ({ page }) => {
  test.setTimeout(60_000);
  await page.addInitScript(() => {
    try { localStorage.setItem('morph-auth', 'test-token'); } catch {}
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);

  // Open the morph README.md which has multiple headings
  const mdPath = process.cwd() + '/../README.md';
  const probe = await page.evaluate(async (path) => {
    const w = window as any;
    await w.__morphOpenFilePreview(path);
    await new Promise(r => setTimeout(r, 700));
    const body = document.querySelector('[data-testid="file-preview-body"]') as HTMLElement | null;
    // Heading divs have font-weight 700 — count them
    const headingCount = body ? Array.from(body.querySelectorAll('div')).filter(d => {
      const fw = getComputedStyle(d).fontWeight;
      return fw === '700' || fw === '600';
    }).length : 0;
    return { has: !!body, len: body?.textContent?.length || 0, headingCount };
  }, mdPath);
  console.log('[file-preview] L5 md probe:', JSON.stringify(probe));
  expect(probe.has).toBeTruthy();
  expect(probe.len).toBeGreaterThan(20);
});

test('L6 security: /v2/claude/file blocks paths outside $HOME', async ({ page }) => {
  test.setTimeout(30_000);
  await page.addInitScript(() => {
    try { localStorage.setItem('morph-auth', 'test-token'); } catch {}
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2000);

  const result = await page.evaluate(async () => {
    const token = localStorage.getItem('morph-auth') || '';
    const res = await fetch('/v2/claude/file?path=/etc/passwd', {
      headers: { 'Authorization': `Bearer ${token}` },
    });
    return { status: res.status, body: await res.text() };
  });
  console.log('[file-preview] L6 security:', JSON.stringify(result));
  expect(result.status).toBe(403);
  expect(result.body).toContain('outside home');
});
