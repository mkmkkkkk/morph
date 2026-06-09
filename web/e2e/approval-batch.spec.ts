import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Approval-batch debounce (2026-05-28).
 *
 * Was: every tap on approve/reject in the morph webapp immediately fires
 *      notifyNerve(...) → Nerve input box gets one keystroke per tap →
 *      orchestrator gets spam-paged.
 * Now: relay maintains a 5min sliding window starting at the FIRST event.
 *      All subsequent events within the window buffer. At T+5min (or on
 *      manual POST /v1/drafts/flush-batch) the relay emits ONE consolidated
 *      line `[morph] approved id1, id2 · rejected id3` via nerve dispatch's
 *      proven 3-step (paste → 0.5s → --no-paste \r). New events within the
 *      window do NOT reset the timer.
 *
 * Tests:
 *   L1 source — server.js wiring (enqueueNerveBatch, _flushNerveBatch with
 *      paste + 500ms sleep + --no-paste \r, 5min window constant).
 *   L2 endpoints — GET /v1/drafts/batch-state + POST /v1/drafts/flush-batch
 *      respond correctly when batch is empty.
 */

const WEB_ROOT = resolve(__dirname, '..');
const RELAY_SERVER = join(WEB_ROOT, '..', 'relay', 'server.js');
const URL = process.env.MORPH_URL || 'http://localhost:3001';
const TOKEN = 'test-token';

test.use({
  extraHTTPHeaders: { 'x-morph-token': TOKEN, 'Authorization': `Bearer ${TOKEN}` },
});

test('L1 source: relay batch wiring (enqueue/flush + 3-step + 5min window)', () => {
  const src = readFileSync(RELAY_SERVER, 'utf8');
  expect(src).toMatch(/function enqueueNerveBatch\(/);
  expect(src).toMatch(/async function _flushNerveBatch\(/);
  // 5-minute window
  expect(src).toMatch(/NERVE_BATCH_WINDOW_MS\s*=\s*5\s*\*\s*60_?000/);
  // 3-step: paste → 500ms → --no-paste \r
  expect(src).toMatch(/'cli',\s*'send-text',\s*'--pane-id',[\s\S]{0,80}line/);
  expect(src).toMatch(/setTimeout\(\s*\(?r?\)?\s*=>\s*setTimeout\([\s\S]{0,30}500\)|new Promise\(\(r\)\s*=>\s*setTimeout\(r,\s*500\)\)/);
  expect(src).toMatch(/'--no-paste',\s*'\\r'/);
  // Format: `[morph] approved … · rejected …`
  expect(src).toMatch(/\[morph\]/);
  expect(src).toMatch(/parts\.join\(' · '\)/);
  // Endpoints
  expect(src).toMatch(/\/v1\/drafts\/batch-state/);
  expect(src).toMatch(/\/v1\/drafts\/flush-batch/);
  // First-event-starts-clock, subsequent taps do NOT reset
  expect(src).toMatch(/_nerveBatch\.firstAt\s*===\s*null/);
  // Approve/reject endpoints now enqueue (not notifyNerve)
  expect(src).toMatch(/enqueueNerveBatch\('approved'/);
  expect(src).toMatch(/enqueueNerveBatch\('rejected'/);
});

test('L2 endpoints: batch-state returns empty when no batch; flush is idempotent', async ({
  request,
}) => {
  // Idempotent flush on empty batch — must not error.
  const flush = await request.post(`${URL}/v1/drafts/flush-batch`, {
    headers: { 'Content-Type': 'application/json' },
    data: {},
  });
  expect(flush.status()).toBe(200);
  const body = await flush.json();
  expect(body).toMatchObject({ ok: true });

  // batch-state surface shape
  const state = await request.get(`${URL}/v1/drafts/batch-state`);
  expect(state.status()).toBe(200);
  const s = await state.json();
  expect(s).toHaveProperty('approved');
  expect(s).toHaveProperty('rejected');
  expect(s).toHaveProperty('firstAt');
  expect(s).toHaveProperty('windowEndsAt');
  expect(Array.isArray(s.approved)).toBe(true);
  expect(Array.isArray(s.rejected)).toBe(true);
  // After flush, both arrays should be empty + firstAt null
  expect(s.approved.length).toBe(0);
  expect(s.rejected.length).toBe(0);
  expect(s.firstAt).toBeNull();
  expect(s.windowEndsAt).toBeNull();
});
