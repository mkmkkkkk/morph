/**
 * sessions-endpoint.test.mjs — live smoke test of the session-list endpoints.
 *
 * Regression target (2026-05-30): after a full reboot /v2/claude/sessions hung
 * (curl 000) and /v1/sessions returned 502 while a giant cold session tree + an
 * unready WezTerm mux blocked the event loop. After the hardening (mux circuit
 * breaker + stale-while-revalidate session cache) both endpoints must answer
 * 200 and well under the 3s the frontend allows before it gives up.
 *
 * Hits the running relay on PORT with STATIC_TOKEN (read from the process env /
 * .env that pm2 loaded). Skips cleanly if the relay isn't up.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const PORT = process.env.PORT || 3001;
const TOKEN = process.env.STATIC_TOKEN || 'test-token';
const BASE = `http://127.0.0.1:${PORT}`;
const DEADLINE_MS = 3000;

async function timedGet(path) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), DEADLINE_MS + 1000);
  const t0 = Date.now();
  try {
    const res = await fetch(`${BASE}${path}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
      signal: ctrl.signal,
    });
    await res.text();
    return { status: res.status, ms: Date.now() - t0 };
  } finally {
    clearTimeout(timer);
  }
}

async function relayUp() {
  try {
    const res = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(1000) });
    return res.ok;
  } catch { return false; }
}

for (const path of ['/v2/claude/sessions?limit=20', '/v1/sessions?limit=20']) {
  test(`${path} answers 200 in < ${DEADLINE_MS}ms`, async (t) => {
    if (!(await relayUp())) { t.skip('relay not running on ' + BASE); return; }
    const { status, ms } = await timedGet(path);
    assert.equal(status, 200, `${path} returned ${status}`);
    assert.ok(ms < DEADLINE_MS, `${path} took ${ms}ms (deadline ${DEADLINE_MS}ms)`);
  });
}
