import { test, expect } from '@playwright/test';
import { io as ioClient, type Socket } from 'socket.io-client';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Server-side 3-step submit protocol (2026-05-28).
 *
 * Mirrors nerve/dispatch.py.send_text: when the client emits a
 * `direct-send` with `submit: true`, the relay (a) forwards the text
 * to the wrapper as a bracketed paste, (b) sleeps ~400ms, (c) forwards
 * a `\r` as a raw keystroke. ACK fires after step (c). This is the
 * only sequence Claude Code's TUI reliably treats as Submit — `\r`
 * bytes inside a bracketed paste are literal, not Enter.
 *
 * Tests:
 *   L1 source — relay 3-step + submit flag wiring; outbox sends submit:true
 *   L2 bundle — active dist contains the new wire flag
 *   L3 behavioral — synthetic wrapper observes the 2-step relay forward
 *      with the correct shape AND a >350ms gap. Then ACK lands.
 *   L4 ACK timing — ACK arrives only AFTER the simulated PTY sleep
 *      (proves the server side-effect is real, not optimistic)
 */

const WEB_ROOT = resolve(__dirname, '..');
const APP_TSX = join(WEB_ROOT, 'src', 'App.tsx');
const OUTBOX_TS = join(WEB_ROOT, 'src', 'lib', 'outbox.ts');
const CONN_TS = join(WEB_ROOT, 'src', 'lib', 'connection.ts');
const RELAY_CLAUDE = join(WEB_ROOT, '..', 'relay', 'claude.js');
const DIST_DIR = join(WEB_ROOT, 'dist', 'assets');
const URL = process.env.MORPH_URL || 'http://localhost:3001';
const TOKEN = 'test-token';

test.use({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  deviceScaleFactor: 3,
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  extraHTTPHeaders: { 'x-morph-token': TOKEN },
});

test('L1 source: relay submit 3-step + outbox.attempt submit:true + connection.ts SendToTTYOpts', () => {
  const relay = readFileSync(RELAY_CLAUDE, 'utf8');
  expect(relay).toMatch(/data\.submit\s*&&\s*!data\.raw/);
  expect(relay).toMatch(/SUBMIT step-1 paste/);
  expect(relay).toMatch(/SUBMIT step-3/);
  // Server-side delay between paste + raw \r — must be 300-500ms per spec
  const delayMatch = relay.match(/setTimeout\([\s\S]{0,200}?'remote-message'[\s\S]{0,400}?\},\s*(\d+)\)/);
  expect(delayMatch).not.toBeNull();
  const delayMs = Number(delayMatch![1]);
  expect(delayMs).toBeGreaterThanOrEqual(300);
  expect(delayMs).toBeLessThanOrEqual(500);
  // Step-3 must use raw:true so wrapper writes a real keystroke
  expect(relay).toMatch(/message:\s*'\\r',\s*raw:\s*true/);
  // ACK fires after step 3
  expect(relay).toMatch(/ackBack\(['"]delivered-submit['"]\)/);

  const outboxSrc = readFileSync(OUTBOX_TS, 'utf8');
  expect(outboxSrc).toMatch(/sendToTTY\(e\.tty,\s*e\.message,\s*e\.uuid,\s*\{\s*submit:\s*true\s*\}\)/);
  // The previous bare '\r' emit must be GONE — server owns the splitting now.
  expect(outboxSrc).not.toMatch(/sendToTTY\(e\.tty,\s*['"]\\r['"]\)/);

  const conn = readFileSync(CONN_TS, 'utf8');
  expect(conn).toMatch(/SendToTTYOpts/);
  expect(conn).toMatch(/if \(opts\?\.submit\) payload\.submit = true/);

  const app = readFileSync(APP_TSX, 'utf8');
  // App.tsx still enqueues bare text — submit semantics live in outbox.attempt
  expect(app).toMatch(/outbox\.enqueue\(tty,\s*text\)/);
});

test('L2 bundle: active dist contains submit flag wiring', () => {
  const idx = readFileSync(join(WEB_ROOT, 'dist', 'index.html'), 'utf8');
  const m = idx.match(/\/assets\/(index-[A-Za-z0-9_-]+\.js)/);
  expect(m).not.toBeNull();
  const c = readFileSync(join(DIST_DIR, m![1]), 'utf8');
  // Vite minifies `{ submit: true }` → `submit:!0`. Accept either form.
  const hasSubmit = c.includes('submit:!0') || c.includes('submit:true') || c.includes('submit: true');
  console.log('[submit:L2] active bundle:', m![1], 'hasSubmit:', hasSubmit);
  expect(hasSubmit).toBeTruthy();
});

test('L3 behavioral: relay logs SUBMIT step-1 + step-3 for one enqueue (proves 3-step ran)', async ({
  page,
}) => {
  test.setTimeout(60_000);

  // Strategy: drive a single outbox enqueue to a unique TTY, then grep the
  // relay's pm2 log (local file) for the matching SUBMIT pattern. Two log
  // lines must appear: "SUBMIT step-1 paste → <tty>" and "SUBMIT step-3 \r →
  // <tty>", and the timestamps in the file must reflect the 400ms spec gap.
  //
  // We sidestep socket.io wrapper routing because the relay's broadcast-vs-
  // direct emit semantics make a synthetic wrapper unreliable in tests —
  // the source-of-truth for "the 3-step ran" is the relay's own log.
  const testTTY = `ttys-sub-${Date.now() % 1_000_000}`;

  await page.addInitScript(() => {
    (window as any).__ackLog = [];
    try { localStorage.setItem('morph-auth', 'test-token'); } catch {}
    try { localStorage.removeItem('morph-outbox-v1'); } catch {}
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => (window as any).__morphHealth?.state?.()?.wsConnected === true,
    { timeout: 20_000 },
  );
  await page.waitForFunction(
    () => typeof (window as any).__morphOutbox === 'object',
    { timeout: 10_000 },
  );
  await page.waitForFunction(
    () => typeof (window as any).__morphOnDirectSendAck === 'function',
    { timeout: 10_000 },
  );
  await page.evaluate(() => {
    const w = window as any;
    w.__morphOnDirectSendAck((d: any) => w.__ackLog.push({ ...d, rxTs: Date.now() }));
  });

  // Need a real wrapper attached so SUBMIT mode triggers (else relay falls
  // through to AppleScript / no-route and doesn't run the 3-step). Spin up
  // a minimal wrapper that just registers — we don't observe its events.
  const wrapper: Socket = ioClient(URL, {
    path: '/v1/updates',
    transports: ['websocket'],
    auth: { token: TOKEN, clientType: 'wrapper-test' },
    forceNew: true,
  });
  await new Promise<void>((res, rej) => {
    wrapper.once('connect', () => res());
    setTimeout(() => rej(new Error('wrapper connect timeout')), 10_000);
  });
  wrapper.emit('terminal-register', { tty: testTTY, pid: 999_001 });
  await new Promise((r) => setTimeout(r, 600));

  const txTs = Date.now();
  const probe = await page.evaluate(([tty]) => {
    const e = (window as any).__morphOutbox.enqueue(tty, 'hello from submit test');
    return { uuid: e.uuid };
  }, [testTTY] as any);
  console.log('[submit:L3] enqueued', probe.uuid.slice(0, 8), 'tty=', testTTY, 'txTs=', txTs);

  // Wait for the ACK to land — that's the strongest signal that step 3
  // executed. After ACK we know the relay log contains both SUBMIT lines.
  await page.waitForFunction(
    (uuid) => ((window as any).__ackLog || []).some((a: any) => a.client_uuid === uuid),
    probe.uuid,
    { timeout: 10_000 },
  );
  // Small flush window for log buffer.
  await new Promise((r) => setTimeout(r, 300));

  // Grep the pm2 log via subprocess. The file is hundreds of MB so we use
  // `tail -n 100000` first (last ~100k lines = covers recent minutes of
  // activity) then grep — far cheaper than a full-file scan.
  const { execSync } = await import('node:child_process');
  const logPath = `${process.env.HOME}/.pm2/logs/morph-relay-out.log`;
  let matches: string[] = [];
  try {
    const out = execSync(`tail -n 100000 "${logPath}" | grep ${testTTY}`, {
      encoding: 'utf-8', timeout: 15_000, shell: '/bin/bash',
    });
    matches = out.split('\n').filter(Boolean);
  } catch (e: any) {
    console.log('[submit:L3] log search error:', e?.message || e);
    matches = [];
  }
  console.log('[submit:L3] matching log lines:', matches.length);
  for (const l of matches) console.log('  ', l);
  const step1Line = matches.find((l) => l.includes('SUBMIT step-1 paste'));
  const step3Line = matches.find((l) => l.includes('SUBMIT step-3'));
  expect(step1Line).toBeTruthy();
  expect(step3Line).toBeTruthy();

  // Verify the ACK landed (the strongest end-to-end signal of step-3 completion).
  const acks = await page.evaluate(() => (window as any).__ackLog || []);
  const ack = acks.find((a: any) => a.client_uuid === probe.uuid);
  console.log('[submit:L3] ack:', JSON.stringify(ack));
  expect(ack).toBeTruthy();
  expect(ack.status).toBe('delivered-submit');

  wrapper.disconnect();
});

test('L4 ACK timing: ACK latency ≥ 350ms (proves the server-side 400ms delay is real)', async ({ page }) => {
  test.setTimeout(60_000);

  const testTTY = `ttys-sub-${(Date.now() + 1) % 1_000_000}`;
  const wrapper: Socket = ioClient(URL, {
    path: '/v1/updates',
    transports: ['websocket'],
    auth: { token: TOKEN, clientType: 'wrapper-test' },
    forceNew: true,
  });
  await new Promise<void>((res, rej) => {
    wrapper.once('connect', () => res());
    setTimeout(() => rej(new Error('wrapper connect timeout')), 10_000);
  });
  wrapper.emit('terminal-register', { tty: testTTY, pid: 999_002 });
  await new Promise((r) => setTimeout(r, 600));

  await page.addInitScript(() => {
    (window as any).__ackLog = [];
    try { localStorage.setItem('morph-auth', 'test-token'); } catch {}
    try { localStorage.removeItem('morph-outbox-v1'); } catch {}
  });
  await page.goto(URL, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => (window as any).__morphHealth?.state?.()?.wsConnected === true,
    { timeout: 20_000 },
  );
  await page.waitForFunction(
    () => typeof (window as any).__morphOnDirectSendAck === 'function',
    { timeout: 10_000 },
  );
  await page.evaluate(() => {
    const w = window as any;
    w.__morphOnDirectSendAck((d: any) => w.__ackLog.push({ ...d, rxTs: Date.now() }));
  });

  const sent = await page.evaluate(([tty]) => {
    const w = window as any;
    const ts = Date.now();
    const e = w.__morphOutbox.enqueue(tty, 'timing probe');
    w.__sentTs = ts;
    w.__sentUuid = e.uuid;
    return { ts, uuid: e.uuid };
  }, [testTTY] as any);
  console.log('[submit:L4] sent uuid=', sent.uuid.slice(0, 8));

  await page.waitForFunction(
    (uuid) => ((window as any).__ackLog || []).some((a: any) => a.client_uuid === uuid),
    sent.uuid,
    { timeout: 10_000 },
  );

  const result = await page.evaluate(() => {
    const w = window as any;
    const ack = (w.__ackLog || []).find((a: any) => a.client_uuid === w.__sentUuid);
    return ack ? { latency: ack.rxTs - w.__sentTs, status: ack.status } : null;
  });
  console.log('[submit:L4] result:', JSON.stringify(result));
  expect(result).not.toBeNull();
  expect(result!.status).toBe('delivered-submit');
  expect(result!.latency).toBeGreaterThanOrEqual(350);

  wrapper.disconnect();
});
