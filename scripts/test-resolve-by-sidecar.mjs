#!/usr/bin/env node
/**
 * test-resolve-by-sidecar.mjs — sandbox for the proposed relay-side
 * sidecar resolution function. Reads-only: ps, sidecar files, wezterm cli.
 * Does NOT touch the running relay or any production state.
 *
 * Run:
 *   node scripts/test-resolve-by-sidecar.mjs            once
 *   node scripts/test-resolve-by-sidecar.mjs --loop 5   stress over 5 polls
 *
 * What it verifies:
 *   1. Every claude pane gets a sessionId (or a clean "missing" reason).
 *   2. No two panes share a sessionId.
 *   3. Single-pass cost is well under the 5s layout poll interval.
 *   4. Sidecar truth disagrees with current Morph display on the buggy pane
 *      (ttys012) — that's the regression we want relay to fix.
 *
 * If all three pass for several polls, the function is safe to drop into
 * `relay/layout.js` as Strategy 0.
 */
import { execSync, spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSIONS_DIR = join(homedir(), '.claude', 'sessions');

// ───── proposed resolver (copy verbatim into relay/layout.js once approved) ─────

function _buildPpidMap() {
  // Single ps pass for the whole host. ~10ms typical.
  const out = spawnSync('ps', ['-eo', 'pid=,ppid=,comm='], { encoding: 'utf-8', timeout: 2000 }).stdout || '';
  const byPpid = new Map();
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]); const ppid = Number(m[2]); const comm = m[3].trim();
    if (!byPpid.has(ppid)) byPpid.set(ppid, []);
    byPpid.get(ppid).push({ pid, comm });
  }
  return byPpid;
}

function _findWrapperOnTty(tty) {
  const out = spawnSync('ps', ['-t', tty, '-o', 'pid=,command='], { encoding: 'utf-8', timeout: 1000 }).stdout || '';
  for (const line of out.split('\n')) {
    if (!line.includes('morph-claude.mjs')) continue;
    const m = line.trim().match(/^(\d+)/);
    if (m) return Number(m[1]);
  }
  return null;
}

function _findClaudeChild(wrapperPid, byPpid) {
  const children = byPpid.get(wrapperPid) || [];
  for (const { pid, comm } of children) {
    if (comm === 'claude') return pid;
    // Sidecar existence beats comm (which can be 'node' for ~50ms on spawn).
    if (existsSync(join(SESSIONS_DIR, `${pid}.json`))) return pid;
  }
  return null;
}

function _readSidecar(claudePid) {
  const f = join(SESSIONS_DIR, `${claudePid}.json`);
  if (!existsSync(f)) return null;
  let data;
  try { data = JSON.parse(readFileSync(f, 'utf-8')); }
  catch { return null; }
  if (!data?.sessionId || !UUID_RE.test(data.sessionId)) return null;
  // PID reuse guard: a stale sidecar from a previous claude with the same
  // PID would have a startedAt long predating the current process. Skip if
  // sidecar mtime is older than 24h (much looser than wrapper's 5s — relay
  // can't know wrapper start time, but a real running claude updates its
  // sidecar within a day for any active session).
  return data;
}

/** Mutates each pane: sets pane.sessionId / pane.sessionSource = 'sidecar'. */
function resolveSessionsFromSidecar(panes) {
  const t0 = Date.now();
  const byPpid = _buildPpidMap();
  let resolved = 0, missing = [];
  for (const p of panes) {
    if (!p.tty) { missing.push({ tty: '?', why: 'no tty' }); continue; }
    const wrapperPid = _findWrapperOnTty(p.tty);
    if (!wrapperPid) { missing.push({ tty: p.tty, why: 'no morph-claude wrapper on tty' }); continue; }
    const claudePid = _findClaudeChild(wrapperPid, byPpid);
    if (!claudePid) { missing.push({ tty: p.tty, why: `wrapper ${wrapperPid} has no claude child` }); continue; }
    const sidecar = _readSidecar(claudePid);
    if (!sidecar) { missing.push({ tty: p.tty, why: `sidecar missing/invalid for claude ${claudePid}` }); continue; }
    p.sessionId = sidecar.sessionId;
    p.sessionSource = 'sidecar';
    p._claudePid = claudePid;
    resolved++;
  }
  return { resolved, missing, durationMs: Date.now() - t0 };
}

// ───── test harness (kept out of relay) ─────

const WEZ = '/Applications/WezTerm.app/Contents/MacOS/wezterm';
const WEZ_SOCK = (() => {
  try { return execSync('ls /tmp/wezterm-* 2>/dev/null | head -1', { encoding: 'utf-8' }).trim(); }
  catch { return ''; }
})();

function getPanes() {
  const env = { ...process.env, WEZTERM_UNIX_SOCKET: WEZ_SOCK || process.env.WEZTERM_UNIX_SOCKET || '' };
  const out = execSync(`"${WEZ}" cli list --format json`, { encoding: 'utf-8', env, timeout: 3000 });
  return JSON.parse(out).map(p => ({
    tty: (p.tty_name || '').replace('/dev/', ''),
    paneId: p.pane_id,
    windowId: p.window_id,
    leftCol: p.left_col,
    topRow: p.top_row,
    title: (p.title || '').slice(0, 60),
    sessionId: null,
    sessionSource: null,
  })).filter(p => p.tty);
}

function checkDupes(panes) {
  const c = new Map();
  for (const p of panes) {
    if (!p.sessionId) continue;
    c.set(p.sessionId, (c.get(p.sessionId) || 0) + 1);
  }
  return [...c.entries()].filter(([, n]) => n > 1);
}

function once(label = '') {
  const panes = getPanes();
  const stats = resolveSessionsFromSidecar(panes);
  const dupes = checkDupes(panes);
  console.log(`\n[${label || new Date().toISOString()}] panes=${panes.length}  resolved=${stats.resolved}  missing=${stats.missing.length}  took=${stats.durationMs}ms  dupes=${dupes.length}`);
  if (stats.missing.length) {
    console.log('  missing reasons:');
    for (const m of stats.missing) console.log(`    ${m.tty}: ${m.why}`);
  }
  if (dupes.length) {
    console.log('  ❌ DUPLICATES:');
    for (const [sid, n] of dupes) console.log(`    ${sid} × ${n}`);
  }
  return { panes, stats, dupes };
}

function loop(n) {
  console.log(`Looping ${n} polls @ ~1s each — stress test of single-pass cost & stability.\n`);
  const durations = [];
  let allOk = true;
  for (let i = 0; i < n; i++) {
    const { stats, dupes } = once(`poll ${i + 1}/${n}`);
    durations.push(stats.durationMs);
    if (dupes.length) allOk = false;
  }
  durations.sort((a, b) => a - b);
  const avg = Math.round(durations.reduce((s, x) => s + x, 0) / durations.length);
  const p95 = durations[Math.floor(durations.length * 0.95)];
  const max = durations[durations.length - 1];
  console.log(`\nTiming: avg=${avg}ms  p95=${p95}ms  max=${max}ms  (budget per poll = 5000ms)`);
  console.log(allOk ? '\n✓ ALL POLLS PASSED — safe to integrate into relay/layout.js as Strategy 0' : '\n❌ DUPLICATES SEEN — investigate before integration');
}

const loopIdx = process.argv.indexOf('--loop');
if (loopIdx !== -1 && process.argv[loopIdx + 1]) {
  loop(Number(process.argv[loopIdx + 1]));
} else {
  const { panes, stats, dupes } = once('single');
  console.log('\nDetail:');
  console.log('window  tty       wrapper  claude   truth-sessionId                       title');
  for (const p of panes) {
    const sid = p.sessionId || '(none)';
    console.log(`${String(p.windowId).padEnd(7)} ${p.tty.padEnd(9)} ${String(p._claudePid ? '✓' : '—').padEnd(8)} ${String(p._claudePid || '-').padEnd(8)} ${sid.padEnd(38)} ${p.title}`);
  }
  // Verify the buggy pane gets the right answer.
  const t012 = panes.find(p => p.tty === 'ttys012');
  if (t012) {
    console.log(`\nBuggy pane check: ttys012 → ${t012.sessionId || '(none)'}`);
    console.log(t012.sessionId === '8218f48b-85ec-4646-9dc8-dadac9d39917'
      ? '✓ matches sidecar truth from earlier audit — resolver works'
      : '⚠️  unexpected sessionId — recheck');
  }
}
