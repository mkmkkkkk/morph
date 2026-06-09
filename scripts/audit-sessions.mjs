#!/usr/bin/env node
/**
 * audit-sessions.mjs — ground-truth session mapping for every WezTerm pane.
 *
 * For each pane WezTerm exposes, walk: tty → wrapper PID (ps -t) → claude PID
 * (pgrep -P wrapper) → ~/.claude/sessions/<pid>.json. Print one row per pane
 * with the authoritative sessionId. Morph's display for each pane must match
 * this — any divergence is a relay bug.
 *
 * Usage: node scripts/audit-sessions.mjs
 *        node scripts/audit-sessions.mjs --watch    (re-run every 5s)
 *        node scripts/audit-sessions.mjs --json     (machine output)
 */
import { execSync, spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const WEZ = '/Applications/WezTerm.app/Contents/MacOS/wezterm';
const WEZ_SOCK = (() => {
  try { return execSync('ls /tmp/wezterm-* 2>/dev/null | head -1', { encoding: 'utf-8' }).trim(); } catch { return ''; }
})();

function getWezPanes() {
  const env = { ...process.env, WEZTERM_UNIX_SOCKET: WEZ_SOCK || process.env.WEZTERM_UNIX_SOCKET || '' };
  const out = execSync(`"${WEZ}" cli list --format json`, { encoding: 'utf-8', env, timeout: 3000 });
  return JSON.parse(out);
}

function ps(args) {
  const r = spawnSync('ps', args, { encoding: 'utf-8', timeout: 2000 });
  return r.stdout || '';
}

function findWrapperPid(tty) {
  const out = ps(['-t', tty, '-o', 'pid=,command=']);
  for (const line of out.split('\n')) {
    if (line.includes('morph-claude.mjs')) {
      const m = line.trim().match(/^(\d+)/);
      if (m) return Number(m[1]);
    }
  }
  return null;
}

function findClaudeChild(wrapperPid) {
  if (!wrapperPid) return null;
  // macOS pgrep -P drops matches when parent and child live on different
  // controlling terminals (which is exactly the case here — node-pty puts
  // the spawned claude on a fresh pty). Fall back to parsing `ps -ef`
  // ourselves: column 3 is PPID, last column is the command.
  const out = ps(['-eo', 'pid=,ppid=,comm=']);
  for (const line of out.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    const [, pid, ppid, comm] = m;
    if (Number(ppid) !== wrapperPid) continue;
    if (comm.trim() === 'claude') return Number(pid);
    if (existsSync(join(homedir(), '.claude', 'sessions', `${pid}.json`))) return Number(pid);
  }
  return null;
}

function readSidecar(claudePid) {
  if (!claudePid) return null;
  const f = join(homedir(), '.claude', 'sessions', `${claudePid}.json`);
  if (!existsSync(f)) return { error: 'sidecar missing' };
  try { return JSON.parse(readFileSync(f, 'utf-8')); }
  catch (e) { return { error: `parse failed: ${e.message}` }; }
}

function audit() {
  const wezPanes = getWezPanes();
  // Group by window, then sort by (top_row, left_col) for stable column-first reading
  const byWindow = new Map();
  for (const p of wezPanes) {
    if (!byWindow.has(p.window_id)) byWindow.set(p.window_id, []);
    byWindow.get(p.window_id).push(p);
  }
  const rows = [];
  for (const [wid, panes] of byWindow) {
    panes.sort((a, b) => (a.left_col - b.left_col) || (a.top_row - b.top_row));
    for (const p of panes) {
      const tty = (p.tty_name || '').replace('/dev/', '');
      if (!tty) continue;
      const wrapperPid = findWrapperPid(tty);
      const claudePid = findClaudeChild(wrapperPid);
      const sidecar = readSidecar(claudePid);
      rows.push({
        window: wid,
        tty,
        col: p.left_col,
        row: p.top_row,
        wrapperPid,
        claudePid,
        truthSessionId: sidecar?.sessionId || null,
        sidecarError: sidecar?.error || null,
        title: (p.title || '').slice(0, 50),
      });
    }
  }
  return rows;
}

function render(rows) {
  console.log(`pane audit — ground truth from ~/.claude/sessions/<pid>.json (${new Date().toISOString()})`);
  console.log('window  tty       col,row   wrapper  claude   truth-sessionId                       title');
  console.log('------  --------  --------  -------  -------  ------------------------------------  -------------------------');
  for (const r of rows) {
    const sid = r.truthSessionId ? r.truthSessionId : (r.sidecarError ? `[${r.sidecarError}]` : '(no claude on pane)');
    console.log(
      `${String(r.window).padEnd(7)} ${r.tty.padEnd(9)} ${(r.col + ',' + r.row).padEnd(9)} ` +
      `${String(r.wrapperPid || '-').padEnd(8)} ${String(r.claudePid || '-').padEnd(8)} ` +
      `${sid.padEnd(38)} ${r.title}`
    );
  }
  // Surface duplicates — same sessionId on multiple panes is impossible if sidecar is truth
  const sidCounts = new Map();
  for (const r of rows) {
    if (!r.truthSessionId) continue;
    sidCounts.set(r.truthSessionId, (sidCounts.get(r.truthSessionId) || 0) + 1);
  }
  const dupes = [...sidCounts.entries()].filter(([, n]) => n > 1);
  if (dupes.length) {
    console.log('\n⚠️  Duplicate sessionIds across panes (should be impossible if sidecar is honest):');
    for (const [sid, n] of dupes) console.log(`  ${sid} × ${n}`);
  }
}

const watch = process.argv.includes('--watch');
const asJson = process.argv.includes('--json');

function once() {
  const rows = audit();
  if (asJson) console.log(JSON.stringify(rows, null, 2));
  else render(rows);
}

once();
if (watch) setInterval(once, 5000);
