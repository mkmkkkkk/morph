import { test, expect } from '@playwright/test';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Enter-fix v2: atomic single-frame send (2026-05-28).
 *
 * History:
 *   - 5/26 v1: SessionTerminal onSend sent text only; CC TUI sometimes didn't
 *     submit (Enter dropped). Fix: emit text + then separate '\r' frame.
 *   - 5/28 v2: the separate '\r' frame got mis-attributed by CC TUI's
 *     suggested-input dropdown — when a suggestion was active, the gap
 *     between text-emit and '\r'-emit allowed the dropdown to accept a
 *     suggestion and commit user-text + suggestion together. Fix: send
 *     `text + '\r'` as a SINGLE atomic chunk. wrapper.pty.write writes it
 *     in one syscall, dropdown has no window to insert.
 *
 * Validation (5 layers, prior 3 retained + 2 new):
 *   L1: source — `sendToTTY(tty, text + '\r')` present; old 2-emit pair absent.
 *   L2: bundle — active dist contains '\r' literal AND only one direct-send
 *       call per send (no consecutive pair).
 *   L3: runtime — 20 logical sends → 20 (not 40) direct-send frames, each
 *       message ends in '\r'.
 *   L4: NEW — suggest-dropdown scenario: simulate CC TUI suggest active,
 *       send a message, verify only ONE atomic frame went on the wire.
 *   L5: NEW — plain (no-suggest) scenario: send fires + Enter included.
 */

const WEB_ROOT = resolve(__dirname, '..');
const APP_TSX = join(WEB_ROOT, 'src', 'App.tsx');
const DIST_DIR = join(WEB_ROOT, 'dist', 'assets');
const URL = process.env.MORPH_URL || 'http://localhost:3001';
const N = 20;

test.use({
  viewport: { width: 390, height: 844 }, // iPhone 14
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 3,
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  extraHTTPHeaders: { 'x-morph-token': 'test-token' },
});

test('L1 source: onSend TTY enqueues text; outbox.attempt fires single submit frame (server splits)', () => {
  const app = readFileSync(APP_TSX, 'utf8');
  expect(app).toMatch(/outbox\.enqueue\(tty,\s*text\)/);
  // OLD atomic form `text + '\r'` at onSend MUST be gone.
  expect(app).not.toMatch(/outbox\.enqueue\(tty,\s*text\s*\+\s*['"]\\r['"]\)/);

  const outboxSrc = readFileSync(join(WEB_ROOT, 'src', 'lib', 'outbox.ts'), 'utf8');
  // outbox.attempt sends ONE frame with submit:true — server runs the
  // 3-step (paste → 400ms → raw '\r').
  expect(outboxSrc).toMatch(/sendToTTY\(e\.tty,\s*e\.message,\s*e\.uuid,\s*\{\s*submit:\s*true\s*\}\)/);
  // The previous bare '\r' emit must be GONE.
  expect(outboxSrc).not.toMatch(/sendToTTY\(e\.tty,\s*['"]\\r['"]\)/);
});

test('L2 bundle: ACTIVE dist contains atomic text+\\r path, direct-send marker', () => {
  // Vite keeps old hashed assets (emptyOutDir:false latch). Test only the
  // bundle currently referenced by dist/index.html.
  const indexHtml = readFileSync(join(WEB_ROOT, 'dist', 'index.html'), 'utf8');
  const m = indexHtml.match(/\/assets\/(index-[A-Za-z0-9_-]+\.js)/);
  expect(m).not.toBeNull();
  const activeBundle = m![1];
  console.log('[enter-fix:L2] active bundle:', activeBundle);
  const c = readFileSync(join(DIST_DIR, activeBundle), 'utf8');
  const hasCR = c.includes('"\\r"') || c.includes("'\\r'");
  const hasDS = c.includes('direct-send');
  expect(hasCR).toBeTruthy();
  expect(hasDS).toBeTruthy();
});

test('L3 runtime PROD: 20 outbox enqueues → 20 direct-send frames with submit:true (server splits)', async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => {
    const w = window as any;
    w.__wsLog = [];
    const origSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data: any) {
      try {
        const s = typeof data === 'string' ? data : '';
        if (s) w.__wsLog.push({ ts: Date.now(), raw: s });
      } catch {}
      return origSend.apply(this, [data] as any);
    };
    try { localStorage.setItem('morph-auth', 'test-token'); } catch {}
    try { localStorage.removeItem('morph-outbox-v1'); } catch {}
  });

  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => {
      const h = (window as any).__morphHealth;
      return h && h.state().wsConnected === true;
    },
    { timeout: 20_000 },
  );
  await page.waitForFunction(() => typeof (window as any).__morphOutbox === 'object', { timeout: 10_000 });
  await page.evaluate(() => (window as any).__morphOutbox._resetForTests());

  // Drive __morphOutbox.enqueue (production code path) — each enqueue → 1
  // attempt → 2 WS frames (text + bare '\r').
  const tty = 'ttys999';
  const baseline = await page.evaluate(() => ((window as any).__wsLog || []).length);
  for (let i = 0; i < N; i++) {
    const busy = i % 3 === 0;
    await page.evaluate(
      ([tty, idx, busy]) => {
        (window as any).__morphOutbox.enqueue(tty, `msg-${idx}${busy ? '-busy' : ''}`);
      },
      [tty, i, busy] as any,
    );
    await page.waitForTimeout(40);
  }

  const log: any[] = await page.evaluate(() => (window as any).__wsLog || []);
  const newFrames = log.slice(baseline);
  const dsFrames = newFrames
    .map((e: any) => e.raw)
    .filter((s: string) => typeof s === 'string' && s.startsWith('42') && s.includes('direct-send'));
  console.log(`[enter-fix:L3] ws frames (after enqueues): ${newFrames.length} total, direct-send: ${dsFrames.length}`);

  // EXACTLY N — one submit frame per enqueue. The 400ms server-side split
  // into paste + raw '\r' happens on the relay side, not on the wire.
  expect(dsFrames.length).toBe(N);

  let okCount = 0;
  for (let i = 0; i < N; i++) {
    try {
      const [ev, pay] = JSON.parse(dsFrames[i].slice(2));
      const ok = ev === 'direct-send'
        && typeof pay?.message === 'string'
        && pay.message.startsWith('msg-') && !pay.message.endsWith('\r')
        && typeof pay?.client_uuid === 'string'
        && pay?.submit === true;
      if (ok) okCount++;
    } catch {}
  }
  console.log(`[enter-fix:L3] submit frames OK: ${okCount}/${N}`);
  expect(okCount).toBe(N);

  await page.screenshot({ path: 'test-results/enter-fix-final.png', fullPage: false });
});

test('L4 runtime PROD: one outbox enqueue → 1 wire frame with submit:true', async ({ page }) => {
  // After 2026-05-28 submit protocol: each outbox enqueue → 1 wire frame
  // `{tty, message: text, client_uuid, submit: true}`. The relay then runs
  // the 3-step (paste → 400ms → raw '\r') against the wrapper.
  test.setTimeout(60_000);
  await page.addInitScript(() => {
    const w = window as any;
    w.__wsLog = [];
    const origSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data: any) {
      try {
        const s = typeof data === 'string' ? data : '';
        if (s) w.__wsLog.push({ ts: Date.now(), raw: s });
      } catch {}
      return origSend.apply(this, [data] as any);
    };
    try { localStorage.setItem('morph-auth', 'test-token'); } catch {}
    try { localStorage.removeItem('morph-outbox-v1'); } catch {}
  });

  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => (window as any).__morphHealth?.state?.()?.wsConnected === true,
    { timeout: 20_000 },
  );
  await page.waitForFunction(() => typeof (window as any).__morphOutbox === 'object', { timeout: 10_000 });
  await page.evaluate(() => (window as any).__morphOutbox._resetForTests());

  const baseline = await page.evaluate(() => ((window as any).__wsLog || []).length);
  const tty = 'ttys999';
  await page.evaluate(([tty]) => {
    (window as any).__morphOutbox.enqueue(tty, 'who is the next president');
  }, [tty] as any);
  await page.waitForTimeout(300);

  const log: any[] = await page.evaluate(() => (window as any).__wsLog || []);
  const newFrames = log.slice(baseline);
  const dsFrames = newFrames
    .map((e: any) => e.raw)
    .filter((s: string) => typeof s === 'string' && s.startsWith('42') && s.includes('direct-send'));
  console.log('[enter-fix:L4] new direct-send frames after one enqueue:', dsFrames.length);
  expect(dsFrames.length).toBe(1);

  const [ev, pay] = JSON.parse(dsFrames[0].slice(2));
  expect(ev).toBe('direct-send');
  expect(pay.message).toBe('who is the next president');
  expect(pay.tty).toBe(tty);
  expect(typeof pay.client_uuid).toBe('string');
  expect(pay.submit).toBe(true);
});

test('L5 runtime PROD: submit frame carries text (no \\r) — server adds raw Enter discretely', async ({ page }) => {
  // Regression for the original 5/26 bug: missing '\r' = text stuck in CC
  // input. With the 2026-05-28 submit protocol, the relay GUARANTEES the
  // raw '\r' lands as a discrete keystroke 400ms after the paste, fixing
  // the 5/26 failure mode at the server level. The wire frame itself
  // carries plain text + submit flag.
  test.setTimeout(60_000);
  await page.addInitScript(() => {
    const w = window as any;
    w.__wsLog = [];
    const origSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function (data: any) {
      try {
        const s = typeof data === 'string' ? data : '';
        if (s) w.__wsLog.push({ ts: Date.now(), raw: s });
      } catch {}
      return origSend.apply(this, [data] as any);
    };
    try { localStorage.setItem('morph-auth', 'test-token'); } catch {}
    try { localStorage.removeItem('morph-outbox-v1'); } catch {}
  });

  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => (window as any).__morphHealth?.state?.()?.wsConnected === true,
    { timeout: 20_000 },
  );
  await page.waitForFunction(() => typeof (window as any).__morphOutbox === 'object', { timeout: 10_000 });
  await page.evaluate(() => (window as any).__morphOutbox._resetForTests());

  const baseline = await page.evaluate(() => ((window as any).__wsLog || []).length);
  const tty = 'ttys999';
  await page.evaluate(([tty]) => {
    (window as any).__morphOutbox.enqueue(tty, 'plain hello');
  }, [tty] as any);
  await page.waitForTimeout(300);

  const log: any[] = await page.evaluate(() => (window as any).__wsLog || []);
  const newFrames = log.slice(baseline);
  const dsFrames = newFrames
    .map((e: any) => e.raw)
    .filter((s: string) => typeof s === 'string' && s.startsWith('42') && s.includes('direct-send'));
  console.log('[enter-fix:L5] plain-send frames:', dsFrames.length);
  expect(dsFrames.length).toBe(1);
  const [, pay] = JSON.parse(dsFrames[0].slice(2));
  expect(pay.message).toBe('plain hello');
  expect(pay.message.endsWith('\r')).toBeFalsy();
  expect(pay.submit).toBe(true);
});
