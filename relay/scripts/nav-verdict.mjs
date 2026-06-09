#!/usr/bin/env node
/**
 * nav-verdict.mjs — real-device UX verdict reader (2026-05-31).
 *
 * The blind loop we keep falling into: desktop Playwright can't reproduce iOS's
 * layout/visual-viewport split, so "nav pinned?" and "did the new build reach the
 * device?" can't be answered from the dev box. This reader turns the on-device
 * `clientLog` telemetry (POSTed to the relay → relay/data/client-events.log) into
 * a DETERMINISTIC verdict you can read with one command — no Xcode, no cloud.
 *
 * How to use (the harness):
 *   1. Deploy (npm run build bumps the bundle + BUILD_TAG; CF purge).
 *   2. On the iPhone: open the morph PWA, then tap any text input (the chat box,
 *      or an Asks/Drafts field) so the keyboard opens. That fires `kb_geom`.
 *   3. On the Mac:  node relay/scripts/nav-verdict.mjs [--expect <build-tag>]
 *
 * It prints:
 *   • DELIVERY — the latest `boot` build tag the device reported (+ age). With
 *     --expect, PASS iff it matches the just-deployed BUILD_TAG (proves the SW
 *     delivery fix: activated bundle == deployed bundle, no stale boot).
 *   • NAV PIN — the latest keyboard-open `kb_geom`: PINNED iff gap (screenH −
 *     tabBottom) ≤ 8px while the keyboard is up; LIFTED otherwise.
 *
 * Exit code: 0 if both known checks pass, 1 otherwise (scriptable for Nerve).
 */
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LOG = resolve(__dirname, '../data/client-events.log');

const args = process.argv.slice(2);
const expectIdx = args.indexOf('--expect');
const expectBuild = expectIdx >= 0 ? args[expectIdx + 1] : null;

let lines;
try {
  lines = readFileSync(LOG, 'utf-8').split('\n').filter(Boolean);
} catch (e) {
  console.error(`[nav-verdict] cannot read ${LOG}: ${e.message}`);
  process.exit(1);
}

const events = [];
for (const l of lines) {
  try { events.push(JSON.parse(l)); } catch { /* skip malformed */ }
}

const fmtAge = (t) => {
  if (!t) return '?';
  const sec = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (sec < 90) return `${sec}s ago`;
  if (sec < 5400) return `${Math.round(sec / 60)}m ago`;
  return `${Math.round(sec / 3600)}h ago`;
};
const last = (pred) => { for (let i = events.length - 1; i >= 0; i--) if (pred(events[i])) return events[i]; return null; };

let ok = true;

// ── DELIVERY: did the freshest deployed build reach the device? ──
const boot = last((e) => e.ev === 'boot');
console.log('\n=== DELIVERY (did the new bundle reach the device?) ===');
if (!boot) {
  console.log('  ⚠ no `boot` event yet — open the PWA on the device.');
  ok = false;
} else {
  console.log(`  device build : ${boot.build}   (${fmtAge(boot.t)}, standalone=${boot.standalone})`);
  console.log(`  controller   : ${boot.controller || '—'}`);
  if (expectBuild) {
    const pass = boot.build === expectBuild;
    console.log(`  expected     : ${expectBuild}`);
    console.log(`  → ${pass ? 'PASS ✅ activated bundle == deployed bundle' : 'FAIL ❌ device still on a STALE build (delivery broken / not reopened yet)'}`);
    if (!pass) ok = false;
  } else {
    console.log('  (pass --expect <build-tag> to assert it matches the just-deployed BUILD_TAG)');
  }
}

// ── NAV PIN: is the bottom nav pinned to the physical screen bottom under keyboard? ──
// ONLY judge REAL-DEVICE samples (standalone PWA + keyboard up). On desktop the
// browser's screen.height ≠ the window height, so the gap calc is meaningless —
// that's the whole reason this harness exists (desktop is not a valid sample).
const kbUpSample = last((e) => e.ev === 'kb_geom' && e.kbUp === true && e.standalone === true);
const anyKbGeom = last((e) => e.ev === 'kb_geom');
console.log('\n=== NAV PIN (TabBar.bottom ≈ screenH while keyboard up — REAL DEVICE only) ===');
if (!kbUpSample) {
  console.log('  ⚠ no real-device (standalone PWA) keyboard-open sample yet.');
  if (anyKbGeom) console.log(`    (latest kb_geom: standalone=${anyKbGeom.standalone}, kbUp=${anyKbGeom.kbUp}, ${fmtAge(anyKbGeom.t)}. On the iPhone PWA, tap a text input so the keyboard opens. Desktop samples don't count.)`);
  else console.log('    open the PWA on the iPhone and tap a text input.');
  ok = false;
} else {
  const s = kbUpSample;
  console.log(`  build=${s.build}  ${fmtAge(s.t)}`);
  console.log(`  navHidden=${s.navHidden}  screenH=${s.screenH}  tabBottom=${s.tabBottom}  gap=${s.gap == null ? '—' : s.gap + 'px'}  innerH=${s.innerH}  vvH=${s.vvH}  kb=${s.kb}`);
  // v4: the nav is HIDDEN while the keyboard is up (display:none). pinned=true via
  // navHidden OR a flush bottom (gap≤8). Either way it never floats above the kb.
  const why = s.navHidden ? 'nav HIDDEN while keyboard up (display:none — nothing to lift)' : 'nav flush with physical bottom (keyboard covers it)';
  console.log(`  → ${s.pinned ? `PINNED ✅ ${why}` : `LIFTED ❌ nav visible ${s.gap}px above the bottom (the bug)`}`);
  if (!s.pinned) ok = false;
}

console.log(`\nVERDICT: ${ok ? 'PASS ✅' : 'PENDING/FAIL ❌'}\n`);
process.exit(ok ? 0 : 1);
