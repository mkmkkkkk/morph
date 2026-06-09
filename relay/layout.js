/**
 * layout.js — WezTerm terminal pane layout detection.
 *
 * Uses `wezterm cli list --format json` for pane enumeration, positions, and TTY mapping.
 * Uses `wezterm cli get-text --pane-id X` for session text matching fallback.
 * Uses `wezterm cli send-text --pane-id X` for input routing.
 *
 * Replaces the Ghostty-specific AX helper, AppleScript, lsof FD sorting,
 * screenshot analysis, and constraint solver. One CLI call does it all.
 */

import { execSync, spawnSync } from 'child_process';
import { homedir } from 'os';
import { join, resolve } from 'path';
import { readFileSync, readdirSync, statSync, existsSync, openSync, readSync, closeSync, fstatSync } from 'fs';

const EMPTY_RESPONSE = { windows: [] };
const CLAUDE_DIR = join(homedir(), '.claude');

// ── WezTerm CLI binary resolution ──────────────────────────────────────────

let _weztermBin = null;

function getWezTermBin() {
  if (_weztermBin) return _weztermBin;
  const candidates = [
    process.env.WEZTERM_CLI_BIN,                          // explicit override / test hook
    '/Applications/WezTerm.app/Contents/MacOS/wezterm',   // decision.md 2026-05-03: prefer the .app
    join(homedir(), 'bin', 'wezterm'),
    '/usr/local/bin/wezterm',
    '/opt/homebrew/bin/wezterm',
  ].filter(Boolean);
  // Resolve by file existence ONLY — never run `wezterm cli` here. On a cold
  // reboot the GUI mux server may not be ready for several seconds; probing it
  // with execSync would block the event loop up to the timeout on EVERY layout
  // poll (this is called from getWezTermPanes/getWezTermPaneText). Mux readiness
  // is handled separately by the circuit breaker below. See decision.md 2026-05-30.
  for (const bin of candidates) {
    try {
      if (existsSync(bin)) { _weztermBin = bin; console.log(`[layout] WezTerm CLI: ${bin}`); return bin; }
    } catch {}
  }
  // No absolute install found — fall back to bare name (PATH lookup at exec
  // time). A missing binary then fails fast with ENOENT (not a timeout).
  _weztermBin = 'wezterm';
  return _weztermBin;
}

// ── WezTerm mux circuit breaker ──────────────────────────────────────────────
// After a full reboot the WezTerm GUI mux server can take many seconds to come
// up; until then every `wezterm cli` call blocks until its timeout. detectLayout()
// runs on a ~5s background poll and issues one `cli list` plus one `cli get-text`
// per unresolved pane — so a down mux means N synchronous multi-second hangs
// every poll, blocking the whole Node event loop and wedging every HTTP endpoint
// (the "reboot → morph empty + 502" failure). The breaker collapses that to a
// single short probe per backoff window: once a `cli` call times out we mark the
// mux down and short-circuit all further calls until the window expires.
let _muxBackoffUntil = 0;
const MUX_BACKOFF_MS = 8000;
function muxIsBackedOff() { return Date.now() < _muxBackoffUntil; }
function tripMuxBackoff() { _muxBackoffUntil = Date.now() + MUX_BACKOFF_MS; }
function clearMuxBackoff() { _muxBackoffUntil = 0; }

/** Test hooks: inspect / reset the mux circuit-breaker deadline. */
export function _getMuxBackoffUntil() { return _muxBackoffUntil; }
export function _resetMuxBackoff() { _muxBackoffUntil = 0; }

// ── WezTerm CLI wrappers ───────────────────────────────────────────────────

/**
 * Get all WezTerm panes via `wezterm cli list --format json`.
 * Returns array of pane objects with window_id, pane_id, tty_name, rows, cols, etc.
 */
function getWezTermPanes() {
  if (muxIsBackedOff()) return [];   // breaker open — fail fast, issue no execSync
  const bin = getWezTermBin();
  if (!bin) return [];
  try {
    const out = execSync(`"${bin}" cli list --format json`, {
      encoding: 'utf-8', timeout: 4000, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const panes = JSON.parse(out);
    clearMuxBackoff();               // mux answered — close the breaker
    return panes;
  } catch (e) {
    tripMuxBackoff();                // timeout / transport error → back off, don't pile up
    console.log(`[layout] wezterm cli list failed (mux backoff ${MUX_BACKOFF_MS}ms): ${e.message}`);
    return [];
  }
}

/**
 * Get text content of a WezTerm pane, including scrollback.
 * Reads up to 300 lines of scrollback to capture conversation content
 * that may have scrolled past the visible viewport.
 */
function getWezTermPaneText(paneId) {
  if (muxIsBackedOff()) return '';   // breaker open — return placeholder, don't hang
  const bin = getWezTermBin();
  if (!bin) return '';
  try {
    return execSync(`"${bin}" cli get-text --pane-id ${paneId} --start-line -300`, {
      encoding: 'utf-8', timeout: 4000, stdio: ['pipe', 'pipe', 'pipe'],
      maxBuffer: 1024 * 1024, // 1MB — scrollback can be large
    });
  } catch {
    tripMuxBackoff();                // a hang here means the mux is unhealthy too
    return '';
  }
}

// ── Utility ────────────────────────────────────────────────────────────────

/** Strip ANSI escape sequences and control characters from terminal text */
function stripAnsi(s) {
  return s
    // CSI sequences: \x1b[ (optional ? > = prefix) (params) (final byte)
    .replace(/\x1b\[[?>=!]?[0-9;]*[a-zA-Z~]/g, '')
    // OSC sequences: \x1b] ... (BEL or ST)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    // DCS/PM/APC sequences
    .replace(/\x1b[P_^][^\x1b]*\x1b\\/g, '')
    // Two-char escapes: \x1b followed by single char (=, >, <, (, ), etc.)
    .replace(/\x1b[^[\]P_^]/g, '')
    // Control chars (except \n \t)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/\r\n?/g, '\n');
}

// ── Session JSONL helpers ──────────────────────────────────────────────────

/**
 * Read the last assistant text message from a session's JSONL file.
 * Tail-reads only the last 256KB to avoid loading multi-MB files.
 */
function getLastAssistantText(cwd, sessionId) {
  const projectId = resolve(cwd).replace(/[\\/.:\\:]/g, '-');
  const file = join(CLAUDE_DIR, 'projects', projectId, `${sessionId}.jsonl`);
  try {
    const TAIL_BYTES = 256 * 1024;
    const fd = openSync(file, 'r');
    const stat = fstatSync(fd);
    const start = Math.max(0, stat.size - TAIL_BYTES);
    const buf = Buffer.allocUnsafe(stat.size - start);
    readSync(fd, buf, 0, buf.length, start);
    closeSync(fd);
    const text = buf.toString('utf-8');
    const allLines = text.split('\n');
    const lines = (start > 0 ? allLines.slice(1) : allLines).filter(Boolean);
    for (let i = lines.length - 1; i >= Math.max(0, lines.length - 50); i--) {
      try {
        const evt = JSON.parse(lines[i]);
        if (evt.type === 'assistant') {
          const blocks = evt.message?.content || [];
          for (const b of blocks) {
            if (b.type === 'text' && b.text) {
              return b.text.length > 200 ? b.text.slice(0, 200) : b.text;
            }
          }
        }
      } catch {}
    }
  } catch {}
  return null;
}

/**
 * Read raw tail of a JSONL file as a single string for substring matching.
 * No JSON parsing — just raw text search.
 */
function getJsonlRawTail(projectId, sessionId) {
  const file = join(CLAUDE_DIR, 'projects', projectId, `${sessionId}.jsonl`);
  try {
    const TAIL_BYTES = 512 * 1024; // 512KB — enough to cover recent conversation
    const fd = openSync(file, 'r');
    const stat = fstatSync(fd);
    const start = Math.max(0, stat.size - TAIL_BYTES);
    const buf = Buffer.allocUnsafe(stat.size - start);
    readSync(fd, buf, 0, buf.length, start);
    closeSync(fd);
    return buf.toString('utf-8');
  } catch {}
  return '';
}

/**
 * Extract content fragments from pane screen text for JSONL matching.
 * Strips TUI chrome (diff markers, line numbers, status bars) to get raw content.
 * Returns 40+ char fragments that may appear verbatim in JSONL raw text.
 */
function extractContentFragments(paneText) {
  if (!paneText) return [];
  const candidates = [];
  const seen = new Set();

  // Blocklist: generic TUI chrome that appears in every Claude session
  const CHROME_RE = /^(Tab|ESC|Enter|idle|compacting|thinking|Co-Authored|Read \d|Added \d|Removed|Update\(|Bash\(|Glob\(|Grep\(|Edit\(|Write\(|Running|Cogitated|Brewed|Sautéed|Gallivanting|Newspapering|ctrl\+|How is Claude|bypass permissions|Claude Code v|Opus \d|Sonnet \d|claude\.ai|shift\+tab)/i;
  const BOX_RE = /^[─━│┃═║╔╗╚╝╠╣╦╩╬├┤┼┬┴╌╍\-|+*#>$%\s▐▛▜▌▝▘█▙▟⏵⏸⏹]+$/;

  for (const line of paneText.split('\n')) {
    let t = line.trim();
    // Strip TUI/diff prefixes
    t = t.replace(/^\s*\d+\s*[-+>]*\s*/, '');
    t = t.replace(/^[⏺⎿▸▹▶◆◇●○•·*⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏✻✽✳✶❯]+\s*/, '');
    t = t.replace(/^\s*[+\-|>]+\s*/, '');
    t = t.trimEnd();
    if (t.length < 20) continue;
    if (CHROME_RE.test(t)) continue;
    if (BOX_RE.test(t)) continue;
    if (/^\[.*\]\s*(relay|ctx:|effort:)/.test(t)) continue;
    // Dedup
    const key = t.slice(0, 50);
    if (seen.has(key)) continue;
    seen.add(key);

    // Entropy score: reward specific numbers, IDs, paths, unique words
    let entropy = 0;
    // Long numbers (timestamps, selftest IDs, etc.) — very high entropy
    entropy += (t.match(/\d{6,}/g) || []).length * 10;
    // UUIDs / hex strings
    entropy += (t.match(/[a-f0-9]{8,}/gi) || []).length * 8;
    // File paths
    entropy += (t.match(/[\w/.-]{3,}\.[\w]{1,5}/g) || []).length * 5;
    // URLs
    entropy += (t.match(/https?:\/\//g) || []).length * 5;
    // CamelCase or snake_case identifiers
    entropy += (t.match(/[a-z][A-Z]|_[a-z]/g) || []).length * 2;
    // Length bonus (longer = more unique)
    entropy += Math.min(t.length / 10, 5);
    // Penalize very common patterns
    if (/^(ok|yes|no|done|error|success|failed|true|false)\b/i.test(t)) entropy -= 5;

    candidates.push({ text: t.slice(0, 80), entropy });
  }
  // Mix: top 10 by entropy + top 10 by length (deduped)
  // High-entropy catches specific IDs/numbers, long text catches unique prose
  const byEntropy = [...candidates].sort((a, b) => b.entropy - a.entropy);
  const byLength = [...candidates].sort((a, b) => b.text.length - a.text.length);
  const result = [];
  const used = new Set();
  for (const c of byEntropy) {
    if (result.length >= 10) break;
    if (used.has(c.text)) continue;
    used.add(c.text);
    result.push(c.text);
  }
  for (const c of byLength) {
    if (result.length >= 20) break;
    if (used.has(c.text)) continue;
    used.add(c.text);
    result.push(c.text);
  }
  return result;
}

/**
 * Read raw tail of a JSONL file for substring matching.
 * Returns raw file bytes as string — no JSON parsing needed.
 */
function getJsonlRawForMatch(projectId, sessionId) {
  const file = join(CLAUDE_DIR, 'projects', projectId, `${sessionId}.jsonl`);
  try {
    const TAIL_BYTES = 1024 * 1024; // 1MB — covers substantial conversation
    const fd = openSync(file, 'r');
    const stat = fstatSync(fd);
    const start = Math.max(0, stat.size - TAIL_BYTES);
    const buf = Buffer.allocUnsafe(stat.size - start);
    readSync(fd, buf, 0, buf.length, start);
    closeSync(fd);
    return buf.toString('utf-8');
  } catch {}
  return '';
}

/** Get session display names from Claude's history.jsonl */
function getSessionDisplayNames() {
  const names = new Map();
  try {
    const histFile = join(CLAUDE_DIR, 'history.jsonl');
    const text = readFileSync(histFile, 'utf-8');
    for (const line of text.split('\n').filter(Boolean)) {
      try {
        const evt = JSON.parse(line);
        if (evt.sessionId && evt.displayName) names.set(evt.sessionId, evt.displayName);
      } catch {}
    }
  } catch {}
  return names;
}

// ── Text previews ──────────────────────────────────────────────────────────

/**
 * Add textPreview to Claude panes from PTY text or JSONL.
 */
function addTextPreviews(panes, ttyMeta) {
  // Priority 1: PTY text from relay's in-memory ttyMeta
  if (ttyMeta && ttyMeta.size > 0) {
    for (const pane of panes) {
      const meta = ttyMeta.get(pane.tty);
      if (meta?.lastPtyText) {
        const raw = stripAnsi(meta.lastPtyText)
          .replace(/[─━│┃┄┅┆┇┈┉┊┋╌╍╎╏═║╔╗╚╝╠╣╦╩╬▐▛▜▌▝▘█▙▟]+/g, '')
          .replace(/\n\s*\n/g, '\n')
          .replace(/[ \t]+/g, ' ')
          .trim();
        const TUI_CHROME = /^(Tab|ESC|Enter|Continue|OK|Retry|Yes|No|Cancel|idle|compacting|\u2191|\u2193|\u21B5|\u2026|thinking|[.*·✶✳✢]+)$/i;
        const lines = raw.split('\n').filter(l => {
          const t = l.trim();
          return t.length > 8 && !TUI_CHROME.test(t);
        });
        pane.textPreview = lines.length > 0 ? lines[lines.length - 1].trim().slice(0, 80) : null;
      }
    }
  }

  // Priority 2: JSONL for panes without PTY text
  let ttyMap = {};
  try { ttyMap = JSON.parse(readFileSync('/tmp/morph-tty-sessions.json', 'utf-8')); } catch {}
  const previewCache = new Map();

  for (const pane of panes) {
    if (pane.textPreview) continue;
    if (pane.process !== 'claude') continue;
    const sid = pane.sessionId || ttyMap[pane.tty]?.sessionId;
    if (!sid) continue;
    if (!previewCache.has(sid)) {
      previewCache.set(sid, getLastAssistantText(pane.cwd || homedir(), sid));
    }
    pane.textPreview = previewCache.get(sid) || null;
  }
}

// ── Process detection ──────────────────────────────────────────────────────

/**
 * Get running processes in a TTY pane. Identifies Claude sessions.
 */
function getPaneProcesses(ttyName) {
  try {
    const out = execSync(`ps -t ${ttyName} -o pid,ppid,args 2>/dev/null`, { encoding: 'utf-8', timeout: 3000 });
    const lines = out.trim().split('\n').slice(1);

    let sessionId = null;
    let topProcess = 'zsh';
    let hasClaude = false;
    let cwd = null;
    let isResumed = false;
    const pids = [];

    for (const line of lines) {
      const trimmed = line.trim();
      const parts = trimmed.split(/\s+/);
      if (parts.length < 3) continue;
      const pid = parts[0];
      const args = parts.slice(2).join(' ');

      if (/\/(login|zsh|bash|sh)$/.test(args.split(/\s+/)[0]) || args.startsWith('-')) continue;

      pids.push(pid);

      if (/\/claude|^claude|morph-claude/.test(args)) {
        topProcess = 'claude';
        hasClaude = true;
        const sidMatch = args.match(/--(?:session-id|resume)\s+([a-f0-9-]+)/);
        if (sidMatch) { sessionId = sidMatch[1]; isResumed = true; }
        else if (/--resume/.test(args)) isResumed = true;
        try {
          const cwdOut = execSync(`lsof -p ${pid} -a -d cwd -Fn 2>/dev/null | grep ^n`, { encoding: 'utf-8', timeout: 2000 }).trim();
          if (cwdOut.startsWith('n')) cwd = cwdOut.slice(1);
        } catch {}
      } else if (/node/.test(args) && topProcess !== 'claude') {
        topProcess = 'node';
      } else if (topProcess === 'zsh') {
        topProcess = args.split(/\s+/)[0].split('/').pop() || 'unknown';
      }
    }

    // idle = only a shell prompt, no Claude running.
    // Transient processes (node, git, etc.) don't count — only Claude matters.
    const idle = !hasClaude;

    return { sessionId, process: topProcess, idle, cwd, pids, isResumed };
  } catch {
    return { sessionId: null, process: 'unknown', idle: true, cwd: null, pids: [], isResumed: false };
  }
}

// ── Session resolution ─────────────────────────────────────────────────────

/**
 * Strategy 0 — sidecar (OS-level deterministic).
 *
 * Claude writes ~/.claude/sessions/<pid>.json on every spawn with the resolved
 * sessionId. Walk tty → wrapper PID (ps -t) → claude PID (ps -ef parent map) →
 * sidecar. This is authoritative: it sidesteps wrapper-self-report races
 * entirely (the bug where two wrappers in the same project both report each
 * other's sessionId via mtime guessing).
 *
 * Pre-deploy validation: scripts/diff-relay-vs-sidecar.mjs showed 3 hard
 * mismatches before this strategy was wired in. After: should be all ✓.
 */
function resolveSessionsFromSidecar(panes) {
  // One ps pass for the whole host, build ppid → children map.
  const psOut = execSync('ps -eo pid=,ppid=,comm=', { encoding: 'utf-8', timeout: 2000 });
  const byPpid = new Map();
  for (const line of psOut.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    const [, pid, ppid, comm] = m;
    if (!byPpid.has(Number(ppid))) byPpid.set(Number(ppid), []);
    byPpid.get(Number(ppid)).push({ pid: Number(pid), comm: comm.trim() });
  }

  const sessionsDir = join(CLAUDE_DIR, 'sessions');
  for (const pane of panes) {
    if (!pane.tty || pane.sessionId) continue;
    // Find morph-claude wrapper on this pty
    let wrapperPid = null;
    try {
      const ttyOut = execSync(`ps -t ${pane.tty} -o pid=,command=`, { encoding: 'utf-8', timeout: 1000 });
      for (const line of ttyOut.split('\n')) {
        if (!line.includes('morph-claude.mjs')) continue;
        const mm = line.trim().match(/^(\d+)/);
        if (mm) { wrapperPid = Number(mm[1]); break; }
      }
    } catch {}
    if (!wrapperPid) continue;
    // Walk wrapper's children for claude (or any child that has a sidecar)
    const kids = byPpid.get(wrapperPid) || [];
    let claudePid = null;
    for (const { pid, comm } of kids) {
      if (comm === 'claude') { claudePid = pid; break; }
      if (existsSync(join(sessionsDir, `${pid}.json`))) { claudePid = pid; break; }
    }
    if (!claudePid) continue;
    const sidecarFile = join(sessionsDir, `${claudePid}.json`);
    if (!existsSync(sidecarFile)) continue;
    let data;
    try { data = JSON.parse(readFileSync(sidecarFile, 'utf-8')); } catch { continue; }
    if (!data?.sessionId) continue;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(data.sessionId)) continue;
    pane.sessionId = data.sessionId;
    pane.sessionSource = 'sidecar';
    pane._claudePid = claudePid;
  }
}

/**
 * Resolve session IDs for Claude panes.
 * Strategy 1: /tmp/morph-tty-sessions.json (wrapper self-reported)
 * Strategy 2: relay's ttyMeta (in-memory registration)
 * Strategy 3: ps --session-id arg (already captured in getPaneProcesses)
 */
function resolveSessionIds(panes, ttyMeta) {
  let ttySessionMap = {};
  try { ttySessionMap = JSON.parse(readFileSync('/tmp/morph-tty-sessions.json', 'utf-8')); } catch {}

  const candidates = [];

  for (let pi = 0; pi < panes.length; pi++) {
    const pane = panes[pi];
    let candidateId = null;
    let fromWrapper = false;

    // Strategy 1: tty-sessions file
    const fileEntry = ttySessionMap[pane.tty];
    if (fileEntry?.sessionId) {
      candidateId = fileEntry.sessionId;
      fromWrapper = true;
    }

    // Strategy 2: relay's terminal registrations
    if (!candidateId && ttyMeta && ttyMeta.size > 0) {
      const meta = ttyMeta.get(pane.tty);
      if (meta?.sessionId) {
        candidateId = meta.sessionId;
        fromWrapper = true;
      }
    }

    // Sidecar (Strategy 0) is OS-level truth — never let wrapper self-report
    // override it, even if the wrapper insists otherwise (it's wrong).
    if (pane.sessionSource === 'sidecar') continue;

    // Wrapper overrides stale --resume args
    if (candidateId && pane.sessionId && candidateId !== pane.sessionId && fromWrapper) {
      // Wrapper override
    } else if (pane.sessionId && !candidateId) {
      continue;
    } else if (!candidateId) {
      continue;
    }

    // Validate: JSONL file must exist
    const meta = ttyMeta?.get(pane.tty);
    const projectId = meta?.projectId || '';
    if (projectId && candidateId) {
      try {
        const jsonlPath = join(CLAUDE_DIR, 'projects', projectId, `${candidateId}.jsonl`);
        const st = statSync(jsonlPath);
        let pidAlive = false;
        if (meta?.pid) {
          try { process.kill(meta.pid, 0); pidAlive = true; } catch {}
        }
        if (!pidAlive) {
          const ageMs = Date.now() - st.mtimeMs;
          if (ageMs > 86400_000) candidateId = null;
        }
      } catch {
        candidateId = null;
      }
    }

    if (candidateId) {
      candidates.push({ paneIdx: pi, candidateId, fromWrapper, pid: meta?.pid || 0 });
    }
  }

  // Dedup: if multiple panes claim the same session, keep the one with the live wrapper PID
  const bySession = new Map();
  for (const c of candidates) {
    if (!bySession.has(c.candidateId)) bySession.set(c.candidateId, []);
    bySession.get(c.candidateId).push(c);
  }

  for (const [sid, group] of bySession) {
    if (group.length === 1) {
      const c = group[0];
      panes[c.paneIdx].sessionId = c.candidateId;
      if (c.fromWrapper) panes[c.paneIdx].sessionSource = 'wrapper';
    } else {
      let winner = null;
      for (const c of group) {
        const fileEntry = ttySessionMap[panes[c.paneIdx].tty];
        const inFile = fileEntry?.sessionId === c.candidateId;
        let pidAlive = false;
        if (c.pid) { try { process.kill(c.pid, 0); pidAlive = true; } catch {} }
        if (!winner) { winner = { ...c, inFile, pidAlive }; continue; }
        const wScore = (winner.inFile ? 2 : 0) + (winner.pidAlive ? 1 : 0);
        const cScore = (inFile ? 2 : 0) + (pidAlive ? 1 : 0);
        if (cScore > wScore) winner = { ...c, inFile, pidAlive };
      }
      if (winner) {
        panes[winner.paneIdx].sessionId = winner.candidateId;
        if (winner.fromWrapper) panes[winner.paneIdx].sessionSource = 'wrapper';
        const losers = group.filter(c => c.paneIdx !== winner.paneIdx);
        console.log(`[layout:session] dedup ${sid.slice(0,8)}: ${panes[winner.paneIdx].tty} wins, ${losers.map(c => panes[c.paneIdx].tty).join(',')} cleared`);
      }
    }
  }
}

/**
 * Strategy 2b: Relay-side mtime discovery for unresolved sessions.
 * For each unresolved TTY with a registered wrapper, check which JSONL files
 * are actively being written to. If there's a 1:1 mapping between unresolved
 * TTYs and recently-active JSONLs (not claimed by others), assign them.
 * Conservative: only assigns when the mapping is unambiguous.
 */
function resolveSessionsByMtime(windows, ttyMeta) {
  // Collect already-claimed sessions and unresolved panes
  const claimedSessions = new Set();
  const unresolved = []; // { pane, meta }
  for (const w of windows) {
    for (const p of w.panes) {
      if (p.sessionId) {
        claimedSessions.add(p.sessionId);
        continue;
      }
      const wrapMeta = p.tty && ttyMeta?.get(p.tty);
      if (wrapMeta?.projectId && wrapMeta.pid) {
        unresolved.push({ pane: p, meta: wrapMeta });
      } else if (p.process === 'claude' && p.cwd) {
        // Bare claude (no morph wrapper) — derive projectId from cwd so mtime
        // strategy can claim it before falling through to brittle text matching.
        const projectId = resolve(p.cwd).replace(/[\\\/.:]/g, '-');
        unresolved.push({
          pane: p,
          meta: { projectId, pid: p.pids?.[0] || 0, registeredAt: 0 },
        });
      }
    }
  }
  if (unresolved.length === 0) return;

  // Group unresolved by projectId
  const byProject = new Map();
  for (const u of unresolved) {
    const pid = u.meta.projectId;
    if (!byProject.has(pid)) byProject.set(pid, []);
    byProject.get(pid).push(u);
  }

  for (const [projectId, group] of byProject) {
    const projectDir = join(CLAUDE_DIR, 'projects', projectId);
    // Find JSONL files modified in last 10 minutes, not claimed by other TTYs
    let candidates;
    try {
      const now = Date.now();
      candidates = readdirSync(projectDir)
        .filter(f => f.endsWith('.jsonl') && !f.startsWith('agent-'))
        .map(f => {
          try {
            const fp = join(projectDir, f);
            const st = statSync(fp);
            const sid = f.replace('.jsonl', '');
            return { sid, mtime: st.mtimeMs, age: now - st.mtimeMs, path: fp };
          } catch { return null; }
        })
        .filter(c => c && c.age < 600_000 && !claimedSessions.has(c.sid))
        .sort((a, b) => a.age - b.age); // most recent first
    } catch { continue; }

    if (candidates.length === 0) continue;

    // Simple case: 1 unresolved TTY, 1 unclaimed recent JSONL → assign
    if (group.length === 1 && candidates.length === 1) {
      const u = group[0];
      const c = candidates[0];
      u.pane.sessionId = c.sid;
      u.pane.sessionSource = 'mtime-1to1';
      console.log(`[layout:mtime] ${u.pane.tty} → ${c.sid.slice(0,8)} (1:1, age=${Math.round(c.age/1000)}s)`);
      continue;
    }

    // Multiple unresolved TTYs: try to match by registration time proximity
    // Each wrapper has registeredAt — find the JSONL whose writes started around that time
    if (group.length > 1 && candidates.length >= group.length) {
      // For each TTY, find the JSONL that was most recently modified AND not already taken
      // Sort TTYs by registration time (earliest first)
      const sorted = [...group].sort((a, b) => (a.meta.registeredAt || 0) - (b.meta.registeredAt || 0));
      const taken = new Set();
      let allMatched = true;

      // First pass: try to uniquely assign based on which JSONL is actively changing
      const assignments = [];
      for (const u of sorted) {
        // Find candidate not yet taken, preferring most recently modified
        const avail = candidates.filter(c => !taken.has(c.sid));
        if (avail.length === 0) { allMatched = false; break; }
        // Don't guess if multiple candidates are equally plausible
        if (avail.length > 1) {
          // Check if one is overwhelmingly more recent (10x age gap)
          if (avail[0].age * 10 < avail[1].age) {
            assignments.push({ u, c: avail[0] });
            taken.add(avail[0].sid);
          } else {
            allMatched = false;
            break;
          }
        } else {
          assignments.push({ u, c: avail[0] });
          taken.add(avail[0].sid);
        }
      }

      if (allMatched && assignments.length === sorted.length) {
        for (const { u, c } of assignments) {
          u.pane.sessionId = c.sid;
          u.pane.sessionSource = 'mtime-multi';
          console.log(`[layout:mtime] ${u.pane.tty} → ${c.sid.slice(0,8)} (multi, age=${Math.round(c.age/1000)}s)`);
        }
      }
    }
  }
}

/**
 * Strategy 3: Match unclaimed Claude panes to JSONL sessions using pane text.
 * Uses `wezterm cli get-text` to read pane content, then word-match against JSONL.
 */
function resolveSessionIdsWithPaneText(windows, ttyMeta, paneIdByTTY) {
  const claimedSessions = new Set();
  for (const w of windows) {
    for (const p of w.panes) {
      if (p.sessionId) claimedSessions.add(p.sessionId);
    }
  }

  const needSession = [];
  for (const w of windows) {
    for (const p of w.panes) {
      if (!p.sessionId && p.process === 'claude') {
        needSession.push(p);
      }
    }
  }
  if (needSession.length === 0) return;

  // Read pane text for unresolved panes
  for (const pane of needSession) {
    const wezPaneId = paneIdByTTY.get(pane.tty);
    if (wezPaneId == null) continue;
    const rawText = getWezTermPaneText(wezPaneId);
    if (rawText) {
      const cleaned = stripAnsi(rawText)
        .replace(/[─━│┃┄┅┆┇┈┉┊┋╌╍╎╏═║╔╗╚╝╠╣╦╩╬▐▛▜▌▝▘█▙▟]+/g, '')
        .replace(/\n\s*\n/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .trim();
      pane.paneText = cleaned;
    }
  }

  // Collect ALL recent JSONL candidates across all project dirs.
  // We scan all project dirs because pane cwd may not match the Claude project dir.
  const allCandidates = []; // [{ id, projectId, mtime }]
  try {
    const projectsDir = join(CLAUDE_DIR, 'projects');
    for (const dirName of readdirSync(projectsDir)) {
      try {
        const dirPath = join(projectsDir, dirName);
        const files = readdirSync(dirPath)
          .filter(f => f.endsWith('.jsonl') && !f.startsWith('agent-'));
        for (const f of files) {
          const id = f.replace('.jsonl', '');
          if (claimedSessions.has(id)) continue;
          const st = statSync(join(dirPath, f));
          if (Date.now() - st.mtimeMs > 86400_000) continue; // 1 day — keep candidate set small
          allCandidates.push({ id, projectId: dirName, mtime: st.mtimeMs });
        }
      } catch {}
    }
  } catch {}
  console.log(`[layout:session] ${allCandidates.length} JSONL candidates across all projects`);

  // Forward matching with uniqueness: extract content fragments from pane text,
  // search each in raw JSONL bytes, only count fragments unique to ONE session.
  // This eliminates false positives from meta-sessions that discuss other sessions.

  // Pre-load raw JSONL for all candidates (cached)
  const t0 = Date.now();
  const jsonlCache = new Map(); // sessionId → rawText
  for (const c of allCandidates) {
    if (!jsonlCache.has(c.id)) {
      jsonlCache.set(c.id, getJsonlRawForMatch(c.projectId, c.id));
    }
  }

  for (const pane of needSession) {
    if (!pane.paneText) continue;

    const fragments = extractContentFragments(pane.paneText);
    if (fragments.length === 0) continue;

    // For each fragment, find which sessions contain it
    const fragSessions = []; // [{ fragment, sessionIds: Set }]
    for (const frag of fragments) {
      const matching = new Set();
      for (const c of allCandidates) {
        if (claimedSessions.has(c.id)) continue;
        const raw = jsonlCache.get(c.id);
        if (raw && raw.includes(frag)) matching.add(c.id);
      }
      fragSessions.push({ fragment: frag, sessionIds: matching });
    }

    // Score: count total fragment hits per session
    const totalScore = new Map(); // sessionId → count of matching fragments
    for (const { sessionIds } of fragSessions) {
      for (const sid of sessionIds) {
        totalScore.set(sid, (totalScore.get(sid) || 0) + 1);
      }
    }

    // Find best and second-best
    let bestId = null, bestTotal = 0, secondTotal = 0;
    for (const [sid, total] of totalScore) {
      if (total > bestTotal) {
        secondTotal = bestTotal;
        bestTotal = total;
        bestId = sid;
      } else if (total > secondTotal) {
        secondTotal = total;
      }
    }

    // Confidence: best must have ≥8 hits AND be ≥3x the second-best.
    // If there's no second-best (only 1 candidate matches), that's perfect.
    // This catches: best=12, second=2 (6x gap → confident)
    // This rejects: best=8, second=6 (ambiguous → not confident)
    const gap = secondTotal > 0 ? bestTotal / secondTotal : bestTotal;
    if (bestId && bestTotal >= 8 && gap >= 3) {
      pane.sessionId = bestId;
      claimedSessions.add(bestId);
      console.log(`[layout:session] matched ${pane.tty} → ${bestId.slice(0,8)} (best:${bestTotal} 2nd:${secondTotal} gap:${gap.toFixed(1)}x frags:${fragments.length})`);
    } else {
      console.log(`[layout:session] no match ${pane.tty} (best:${bestTotal} 2nd:${secondTotal} gap:${gap.toFixed(1)}x frags:${fragments.length})`);
    }
    // Signal that matching was attempted — prevents mtime fallback from guessing wrong
    pane._matchAttempted = true;
  }
  console.log(`[layout:session] matching took ${Date.now() - t0}ms for ${needSession.length} panes, ${allCandidates.length} candidates`);
}

/**
 * Validate session mappings: cross-check claimed sessions against pane text.
 */
function validateSessionMappings(windows, ttyMeta, paneIdByTTY) {
  const panes = [];
  for (const w of windows) {
    for (const p of w.panes) {
      if (p.sessionId && p.process === 'claude' && p.sessionSource !== 'wrapper') panes.push(p);
    }
  }
  if (panes.length < 2) return;

  // Read pane text for validation if not already present
  for (const p of panes) {
    if (!p.paneText) {
      const wezPaneId = paneIdByTTY.get(p.tty);
      if (wezPaneId == null) continue;
      const rawText = getWezTermPaneText(wezPaneId);
      if (rawText) {
        p.paneText = stripAnsi(rawText)
          .replace(/[─━│┃┄┅┆┇┈┉┊┋╌╍╎╏═║╔╗╚╝╠╣╦╩╬▐▛▜▌▝▘█▙▟]+/g, '')
          .replace(/\n\s*\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
      }
    }
  }

  function matchScore(paneText, jsonlText) {
    if (!paneText || !jsonlText) return 0;
    const pt = paneText.toLowerCase();
    const words = jsonlText.toLowerCase().split(/\s+/).filter(w => w.length > 3);
    let score = 0;
    for (const w of words) { if (pt.includes(w)) score++; }
    return score;
  }

  const allAssignedSessions = new Set();
  for (const w of windows) {
    for (const p of w.panes) {
      if (p.sessionId) allAssignedSessions.add(p.sessionId);
    }
  }

  const candidateIds = new Set(panes.map(p => p.sessionId));
  const scannedProjects = new Set();
  for (const p of panes) {
    const meta = ttyMeta?.get(p.tty);
    const cwd = meta?.cwd || homedir();
    const projectId = resolve(cwd).replace(/[\\/.:\\:]/g, '-');
    if (scannedProjects.has(projectId)) continue;
    scannedProjects.add(projectId);
    try {
      const projectDir = join(CLAUDE_DIR, 'projects', projectId);
      for (const f of readdirSync(projectDir)) {
        if (!f.endsWith('.jsonl') || f.startsWith('agent-')) continue;
        const id = f.replace('.jsonl', '');
        if (allAssignedSessions.has(id) && !candidateIds.has(id)) continue;
        const st = statSync(join(projectDir, f));
        if (Date.now() - st.mtimeMs > 86400_000) continue;
        candidateIds.add(id);
      }
    } catch {}
  }

  const sessionIds = [...candidateIds];
  const sessionTexts = new Map();
  for (const sid of sessionIds) {
    const ownerPane = panes.find(p => p.sessionId === sid);
    const meta = ownerPane ? ttyMeta?.get(ownerPane.tty) : null;
    const cwd = meta?.cwd || (ttyMeta?.values().next().value?.cwd) || homedir();
    sessionTexts.set(sid, getLastAssistantText(cwd, sid) || '');
  }

  const scores = panes.map(p =>
    sessionIds.map(sid => matchScore(p.paneText, sessionTexts.get(sid)))
  );

  const currentMapping = panes.map(p => sessionIds.indexOf(p.sessionId));
  let currentTotal = 0;
  for (let i = 0; i < panes.length; i++) currentTotal += scores[i][currentMapping[i]];

  let bestMapping = [...currentMapping];
  let bestTotal = currentTotal;

  const N = panes.length;
  const M = sessionIds.length;

  if (N <= 8 && M <= 20) {
    function search(depth, used, mapping) {
      if (depth === N) {
        let total = 0;
        for (let i = 0; i < N; i++) total += scores[i][mapping[i]];
        if (total > bestTotal) {
          bestTotal = total;
          bestMapping = [...mapping];
        }
        return;
      }
      for (let j = 0; j < M; j++) {
        if (used.has(j)) continue;
        used.add(j);
        mapping[depth] = j;
        search(depth + 1, used, mapping);
        used.delete(j);
      }
    }
    search(0, new Set(), new Array(N));
  }

  if (bestTotal > currentTotal) {
    const changes = [];
    for (let i = 0; i < panes.length; i++) {
      if (bestMapping[i] !== currentMapping[i]) {
        changes.push(`${panes[i].tty}: ${panes[i].sessionId.slice(0,8)}->${sessionIds[bestMapping[i]].slice(0,8)}`);
        panes[i].sessionId = sessionIds[bestMapping[i]];
      }
    }
    if (changes.length > 0) {
      console.log(`[layout:validate] reassigned sessions (score ${currentTotal}->${bestTotal}): ${changes.join(', ')}`);
      const displayNames = getSessionDisplayNames();
      for (const p of panes) {
        p.display = (p.sessionId && displayNames.has(p.sessionId))
          ? displayNames.get(p.sessionId) : null;
      }
    }
  }
}

// ── Main entry points ──────────────────────────────────────────────────────

/**
 * Detect full layout from WezTerm CLI.
 * Returns { windows: [{ id, bounds, panes: [...] }] }
 */
export function detectLayout(ttyMeta, registeredTTYs = new Set()) {
  try {
    const wezPanes = getWezTermPanes();
    if (wezPanes.length === 0) return EMPTY_RESPONSE;

    // Build pane_id → tty lookup
    const paneIdByTTY = new Map(); // tty_name (e.g. "ttys031") → wezterm pane_id
    for (const wp of wezPanes) {
      if (wp.tty_name) {
        const ttyName = wp.tty_name.replace('/dev/', '');
        paneIdByTTY.set(ttyName, wp.pane_id);
      }
    }

    // Group by window
    const windowMap = new Map(); // window_id → [wezPane, ...]
    for (const wp of wezPanes) {
      if (!windowMap.has(wp.window_id)) windowMap.set(wp.window_id, []);
      windowMap.get(wp.window_id).push(wp);
    }

    // Compute fractional positions per window
    const windows = [];
    const displayNames = getSessionDisplayNames();

    for (const [windowId, wPanes] of windowMap) {
      // Compute window total dimensions from pane cell offsets + sizes
      const maxCol = Math.max(...wPanes.map(p => (p.left_col || 0) + p.size.cols));
      const maxRow = Math.max(...wPanes.map(p => (p.top_row || 0) + p.size.rows));

      const panes = [];
      for (const wp of wPanes) {
        const ttyName = (wp.tty_name || '').replace('/dev/', '');
        if (!ttyName) continue;

        // Process detection
        const procInfo = getPaneProcesses(ttyName);

        // Fractional position within window
        const leftCol = wp.left_col || 0;
        const topRow = wp.top_row || 0;
        const x = maxCol > 0 ? leftCol / maxCol : 0;
        const y = maxRow > 0 ? topRow / maxRow : 0;
        const w = maxCol > 0 ? wp.size.cols / maxCol : 1;
        const h = maxRow > 0 ? wp.size.rows / maxRow : 1;

        panes.push({
          tty: ttyName,
          rows: wp.size.rows,
          cols: wp.size.cols,
          x, y, w, h,
          sessionId: null, // resolved only by phrase matching
          sessionSource: null,
          display: null,
          process: procInfo.process,
          idle: procInfo.idle,
          isResumed: procInfo.isResumed,
          cwd: procInfo.cwd || (wp.cwd ? decodeURIComponent(new URL(wp.cwd).pathname) : null),
          focused: wp.is_active || false,
          title: wp.title || null,
          textPreview: null,
          routable: registeredTTYs.has(ttyName),
          _wezPaneId: wp.pane_id,
        });
      }

      // Text previews (for display, not matching)
      addTextPreviews(panes, ttyMeta);

      // Refine idle for Claude panes: detect from PTY screen text
      // Claude Code shows spinner/thinking when active, ">" prompt when idle
      if (ttyMeta && ttyMeta.size > 0) {
        for (const p of panes) {
          if (p.process !== 'claude') continue;
          const meta = ttyMeta.get(p.tty);
          if (!meta?.lastPtyText) continue;
          const raw = meta.lastPtyText.slice(-500);
          // Check last few lines for idle indicators (> prompt at start of line)
          const lines = raw.split('\n').map(l => l.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim()).filter(Boolean);
          const tail = lines.slice(-5).join('\n');
          // Claude is idle when screen shows ">" prompt or "idle" status
          const isClaudeIdle = /^>\s*$/m.test(tail) || /\bidle\b/i.test(tail);
          p.idle = isClaudeIdle;
        }
      }

      // Attach raw PTY text for matching
      for (const p of panes) {
        const meta = ttyMeta?.get(p.tty);
        if (meta?.lastPtyText) p._lastPtyText = meta.lastPtyText.slice(-2000);
      }

      // Display names
      for (const p of panes) {
        p.display = (p.sessionId && displayNames.has(p.sessionId))
          ? displayNames.get(p.sessionId) : null;
      }

      // Compute window pixel dimensions from pane pixel sizes + cell offsets
      // Use pixel_width/height and cell positions to derive total window size
      let totalPixelW = 0, totalPixelH = 0;
      // Find unique columns (by left_col) and sum their pixel widths
      const colWidths = new Map(); // left_col → pixel_width
      const rowHeights = new Map(); // top_row → pixel_height
      for (const wp of wPanes) {
        const lc = wp.left_col || 0;
        const tr = wp.top_row || 0;
        if (!colWidths.has(lc) || wp.size.pixel_width > colWidths.get(lc)) {
          colWidths.set(lc, wp.size.pixel_width);
        }
        if (!rowHeights.has(tr) || wp.size.pixel_height > rowHeights.get(tr)) {
          rowHeights.set(tr, wp.size.pixel_height);
        }
      }
      // Sum unique column widths for total width
      const uniqueCols = [...new Set(wPanes.map(p => p.left_col || 0))].sort((a, b) => a - b);
      for (const lc of uniqueCols) totalPixelW += colWidths.get(lc) || 0;
      // Sum unique row heights at column 0 for total height
      const col0Panes = wPanes.filter(p => (p.left_col || 0) === uniqueCols[0]);
      const uniqueRows = [...new Set(col0Panes.map(p => p.top_row || 0))].sort((a, b) => a - b);
      for (const tr of uniqueRows) totalPixelH += rowHeights.get(tr) || 0;

      // Aspect ratio: use pixel dimensions, normalize to unit width
      const aspect = totalPixelW > 0 && totalPixelH > 0
        ? totalPixelH / totalPixelW
        : 0.6; // fallback to ~16:10

      windows.push({
        id: windowId,
        bounds: { x: 0, y: 0, w: 1, h: aspect },
        panes,
      });
    }

    // Strategy 0: sidecar — OS-level truth from ~/.claude/sessions/<pid>.json.
    // Runs first; wins over any later strategy.
    for (const w of windows) {
      resolveSessionsFromSidecar(w.panes);
    }

    // Primary session resolution: wrapper registrations + ttyMeta + ps args
    // (skipped for panes already resolved by sidecar).
    for (const w of windows) {
      resolveSessionIds(w.panes, ttyMeta);
    }

    // Strategy 2b: mtime-based discovery DISABLED — decision.md says session
    // sources must be deterministic. mtime guessing wrong-matches empty panes
    // to the most recently modified JSONL (almost always belongs to another
    // session). Better to show nothing than show wrong content.
    // resolveSessionsByMtime(windows, ttyMeta);

    // Strategy 3: pane-text → JSONL word matching DISABLED — Terminus-style fallback.
    // Even with the 8-hit + 3x-gap threshold, empty/near-empty panes still
    // false-match to old sessions in the same project. Without a deterministic
    // source (wrapper file or ttyMeta), we leave sessionId null → frontend
    // renders the pane as a pure PTY mirror (App.tsx:2729 "Panel: pure PTY
    // relay"). Wrapped claude (morph-claude) still gets rich JSONL view via
    // Strategy 1+2.
    // resolveSessionIdsWithPaneText(windows, ttyMeta, paneIdByTTY);

    // Clean internal fields before returning (keep _wezPaneId — relay needs it for fallback)
    for (const w of windows) {
      for (const p of w.panes) {
        delete p._lastPtyText;
        delete p.paneText;
      }
    }

    return { windows };
  } catch (err) {
    console.error(`[layout] detection failed: ${err.message}`);
    return EMPTY_RESPONSE;
  }
}

/**
 * Send text input to a TTY via WezTerm CLI.
 * Finds the WezTerm pane_id for the given TTY name, then uses send-text.
 */
export function inputToTTY(tty, text) {
  const bin = getWezTermBin();
  if (!bin) {
    console.log(`[layout:input] no WezTerm CLI`);
    return false;
  }

  try {
    const wezPanes = getWezTermPanes();
    const match = wezPanes.find(p => p.tty_name === `/dev/${tty}`);
    if (!match) {
      console.log(`[layout:input] tty ${tty} not found in WezTerm`);
      return false;
    }

    // send-text sends as paste; for commands we want to add newline.
    // CRITICAL: use spawnSync with argv array, NOT execSync with a string template.
    // JSON.stringify(payload) inside a shell-quoted string turns 0x0A into the
    // literal two-char "\n" (bash double-quotes don't interpret \n), so the
    // pane would receive the string "ls\n" instead of an Enter keypress.
    const payload = text.endsWith('\n') ? text : text + '\n';
    const r = spawnSync(bin, [
      'cli', 'send-text',
      '--pane-id', String(match.pane_id),
      '--no-paste',
      '--', payload,
    ], { timeout: 3000, stdio: 'pipe' });
    if (r.status !== 0) {
      console.log(`[layout:input] wezterm send-text failed for ${tty}: ${r.stderr?.toString().trim()}`);
      return false;
    }
    console.log(`[layout:input] sent ${text.length} chars to pane ${match.pane_id} (${tty})`);
    return true;
  } catch (e) {
    console.log(`[layout:input] failed for ${tty}: ${e.message}`);
    return false;
  }
}
