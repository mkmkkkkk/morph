/**
 * layout-mux.test.mjs — proves the WezTerm mux circuit breaker.
 *
 * Regression target (2026-05-30): after a full reboot the WezTerm GUI mux
 * server is not ready for several seconds. Every `wezterm cli` call blocks
 * until its timeout. The layout poll fires one `cli list` + one `cli get-text`
 * per unresolved pane every 5s, so a down mux meant N synchronous multi-second
 * hangs per poll — blocking the Node event loop and wedging every HTTP endpoint
 * ("reboot → morph empty + 502"). The breaker must collapse that to a single
 * short probe per backoff window.
 *
 * Strategy: point WEZTERM_CLI_BIN at a script that hangs (`sleep 30`). Assert:
 *  1. The FIRST detectLayout() returns within one execSync timeout (not 30s).
 *  2. The SECOND detectLayout() returns near-instantly (breaker is open — no
 *     execSync issued), proving the poll can no longer pile up hangs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Fake wezterm that simulates a down mux: every invocation hangs.
const dir = mkdtempSync(join(tmpdir(), 'wez-'));
const fakeBin = join(dir, 'wezterm');
writeFileSync(fakeBin, '#!/bin/sh\nsleep 30\n');
chmodSync(fakeBin, 0o755);
process.env.WEZTERM_CLI_BIN = fakeBin;

const { detectLayout, _resetMuxBackoff, _getMuxBackoffUntil } = await import('../layout.js');

test('mux down: first detectLayout is bounded, never hangs to the sleep', () => {
  _resetMuxBackoff();
  const t0 = Date.now();
  const res = detectLayout(new Map(), new Set());
  const dt = Date.now() - t0;
  assert.deepEqual(res, { windows: [] }, 'down mux must degrade to empty layout');
  // One execSync probe at ~4s timeout. Must be far below the 30s fake sleep.
  assert.ok(dt < 8000, `first call took ${dt}ms — expected < 8000 (one bounded probe)`);
  assert.ok(_getMuxBackoffUntil() > Date.now(), 'breaker must trip after a failed probe');
});

test('mux down: second detectLayout short-circuits (breaker open, no execSync)', () => {
  // Do NOT reset — rely on the breaker tripped by the previous test.
  assert.ok(_getMuxBackoffUntil() > Date.now(), 'precondition: breaker still open');
  const t0 = Date.now();
  const res = detectLayout(new Map(), new Set());
  const dt = Date.now() - t0;
  assert.deepEqual(res, { windows: [] });
  assert.ok(dt < 300, `second call took ${dt}ms — expected < 300 (no execSync while backed off)`);
});
