/**
 * relay-core.js — Shared state and session management helpers.
 *
 * Extracted from claude.js so both the local-spawn path (claude.js)
 * and the future worker-bridge can share the same state.
 *
 * Everything here is a named export.
 */

import { execSync } from 'child_process';
import { readdirSync, readFileSync, statSync, writeFileSync, mkdirSync, openSync, readSync, closeSync, existsSync, realpathSync } from 'fs';
import { join, resolve } from 'path';
import { homedir } from 'os';
import { bufferOutputEvent, getBufferedOutputEvents, clearOutputBuffer, cleanStaleOutputBuffers } from './store.js';

// ─── Config constants ───────────────────────────────────────────────────────

export const WORK_DIR = process.env.DEFAULT_CWD || homedir();
export const MAX_CONCURRENT_SESSIONS = 6;
export const SYSTEM_SESSION_ID = 'a0a0a0a0-0e00-4000-a000-000000000099';
export const HEARTBEAT_SESSION_ID = 'a0a0a0a0-0e00-4000-a000-000000000088';
export const FIXED_SESSION = 'a0a0a0a0-0e00-4000-a000-000000000002';
export const ALLOWED_MODELS = new Set([
  'claude-opus-4-6',
  'claude-sonnet-4-6',
  'claude-haiku-4-5-20251001',
]);

// ─── Active sessions map ────────────────────────────────────────────────────

/** Active Claude processes: sessionId → { process, cwd, claudeSessionId, ... } */
export const active = new Map();

// ─── Usage tracking ─────────────────────────────────────────────────────────

const _serverStartTime = Date.now();
let _messagesToday = 0;
let _totalSessions = 0;
let _messageDayKey = new Date().toDateString();

export function getUsage() {
  return {
    messagesToday: _messagesToday,
    totalSessions: _totalSessions,
    uptimeMs: Date.now() - _serverStartTime,
  };
}

export function bumpMessageCount() {
  const today = new Date().toDateString();
  if (today !== _messageDayKey) { _messageDayKey = today; _messagesToday = 0; }
  _messagesToday++;
}

export function bumpSessionCount() {
  _totalSessions++;
}

// ─── Session errors map ─────────────────────────────────────────────────────

/** Last error per session — shown on session cards: sessionId → { text, ts } */
export const sessionErrors = new Map();

// ─── Error log (ring buffer) ────────────────────────────────────────────────

const _errorLog = [];
const MAX_ERROR_LOG = 50;

export function logError(sessionId, type, detail) {
  _errorLog.push({ ts: new Date().toISOString(), sid: sessionId?.slice(0, 8), type, detail });
  if (_errorLog.length > MAX_ERROR_LOG) _errorLog.shift();
}

export function getErrorLog() {
  return _errorLog;
}

// Push fallback disabled — phone only cares about session exit/error
export function maybePushFallback() {}

// ─── Output buffer helpers (SQLite-backed, survives relay restarts, 10 min TTL) ─

export function bufferEvent(sessionId, event, data) {
  try { bufferOutputEvent(sessionId, event, data); } catch (e) {
    console.error('[buffer] write failed:', e.message);
  }
}

export function getBufferedEvents(sessionId, sinceTs = 0) {
  try { return getBufferedOutputEvents(sessionId, sinceTs); } catch { return []; }
}

export function clearBuffer(sessionId) {
  try { clearOutputBuffer(sessionId); } catch {}
}

// Periodic cleanup of stale buffer entries (>10 min)
setInterval(() => {
  try { cleanStaleOutputBuffers(); } catch {}
}, 60_000);

// ─── Persistence: active map + killed blacklist + owned sessions ────────────

const ACTIVE_FILE = '/tmp/morph-active.json';
const KILLED_FILE = '/tmp/morph-killed.json';
const OWNED_FILE = '/tmp/morph-owned.json';

export function loadKilled() {
  try { return new Set(JSON.parse(readFileSync(KILLED_FILE, 'utf-8'))); } catch { return new Set(); }
}

export function saveKilled(set) {
  try { writeFileSync(KILLED_FILE, JSON.stringify([...set])); } catch {}
}

function _loadOwned() {
  try { return new Set(JSON.parse(readFileSync(OWNED_FILE, 'utf-8'))); } catch { return new Set(); }
}

function _saveOwned(set) {
  try { writeFileSync(OWNED_FILE, JSON.stringify([...set])); } catch {}
}

// Server-side killed set — prevents dead sessions from reappearing via terminal detection
export const killedIds = loadKilled();

// Relay-owned sessions — only these appear in session list (no terminal leakage on bare metal)
export const ownedIds = _loadOwned();

export function markOwned(sessionId) {
  ownedIds.add(sessionId);
  _saveOwned(ownedIds);
}

/** Check if a PID is truly alive (not a zombie) */
export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0); // throws if PID doesn't exist
    // Exists — but could be zombie. Check /proc/<pid>/stat
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8');
      // Format: "pid (comm) state ..." — state Z = zombie
      const m = stat.match(/\) (\S)/);
      if (m && m[1] === 'Z') return false;
    } catch {} // /proc not available (macOS) — trust kill(0)
    return true;
  } catch { return false; }
}

export function persistActive() {
  const entries = [];
  for (const [sid, info] of active) {
    if (info.process && !info.process.killed && isProcessAlive(info.process.pid)) {
      entries.push({ sid, pid: info.process.pid });
    }
  }
  try { writeFileSync(ACTIVE_FILE, JSON.stringify(entries)); } catch {}
}

// ─── Orphan management ──────────────────────────────────────────────────────

let _pendingOrphans = [];

/** On startup: collect orphaned relay-spawned sessions for kill+resume once io is available */
export function collectOrphans() {
  try {
    const entries = JSON.parse(readFileSync(ACTIVE_FILE, 'utf-8'));
    for (const { sid, pid } of entries) {
      if (active.has(sid)) continue;
      if (!isProcessAlive(pid)) continue;
      _pendingOrphans.push({ sid, pid });
      console.log(`[restore] session ${sid.slice(0, 8)} pid=${pid} — queued for kill+resume`);
    }
  } catch {}
}

export function getPendingOrphans() {
  return _pendingOrphans;
}

export function clearPendingOrphans() {
  _pendingOrphans = [];
}

// ─── Graceful shutdown ──────────────────────────────────────────────────────

process.on('SIGTERM', () => {
  console.log(`[relay] SIGTERM — killing ${active.size} active sessions`);
  for (const [, info] of active) {
    try { process.kill(info.process.pid, 'SIGTERM'); } catch {}
  }
  persistActive();
  setTimeout(() => process.exit(0), 1500);
});

// ─── Sessions cache ─────────────────────────────────────────────────────────

let _sessionsCache = null;
let _sessionsCacheTs = 0;
const SESSIONS_CACHE_TTL = 15000; // 15s

export function bustSessionsCache() {
  _sessionsCacheTs = 0;
}

// ─── Terminal PID detection ─────────────────────────────────────────────────

let _terminalPids = [];
let _termPidsTs = 0;
const PS_CACHE_TTL = 5000; // 5s

export const isDocker = existsSync('/.dockerenv');

/**
 * Get PIDs of terminal claude processes (spawned from a real shell or Docker init).
 * Whitelist: parent must be a known shell (bash, zsh, fish, tmux, etc.)
 * OR ppid 0/1 (Docker init — reparented orphans).
 * Excludes: relay-spawned (PPID=node/su) and subagents (PPID=claude).
 */
export function getTerminalClaudePids() {
  const now = Date.now();
  if (now - _termPidsTs < PS_CACHE_TTL) return _terminalPids;
  try {
    const relayPids = new Set([...active.values()].map(a => String(a.process?.pid)).filter(Boolean));
    // macOS ps -eo comm prints full path (/usr/local/bin/claude), Linux prints basename
    const script = `ps -eo pid,ppid,stat,comm 2>/dev/null | awk '($4=="claude" || $4~/\\/claude$/) && $3!~/Z/{print $1, $2}' | while read cpid pp; do
        pcomm=$(ps -o comm= -p "$pp" 2>/dev/null)
        pcomm="\${pcomm##*/}"
        pcomm="\${pcomm#-}"
        case "$pcomm" in
          bash|zsh|fish|tmux|screen|login|sshd|kitty|alacritty|wezterm|ghostty) echo "$cpid";;
          claude) ;;
          node|su) ;;
          *) if [ "$pp" = "0" ] || [ "$pp" = "1" ]; then echo "$cpid"; fi;;
        esac
    done`;
    const out = execSync(script, { encoding: 'utf-8', timeout: 2000, shell: true });
    _terminalPids = out.trim().split('\n').filter(Boolean)
      .filter(pid => !relayPids.has(pid));
  } catch { _terminalPids = []; }
  _termPidsTs = now;
  return _terminalPids;
}

export function getTerminalClaudeCount() {
  return getTerminalClaudePids().length;
}

/**
 * Bust the terminal PID cache (e.g. after killing a terminal Claude).
 */
export function bustTermPidsCache() {
  _termPidsTs = 0;
}

// ─── listActiveSessions() ───────────────────────────────────────────────────

/**
 * Detect truly active sessions: terminal Claude PIDs grouped by CWD,
 * then pick top-N most recent .jsonl files per project (N = PID count for that CWD).
 * Also includes relay-managed sessions from the active map.
 * Cached for SESSIONS_CACHE_TTL ms.
 */
function _buildActiveSessions() {
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  const projectsDir = join(claudeDir, 'projects');

  // Build display name index from history.jsonl
  const displayMap = new Map();
  try {
    const historyPath = join(claudeDir, 'history.jsonl');
    const stat = statSync(historyPath);
    const TAIL = 65536;
    const start = Math.max(0, stat.size - TAIL);
    const fd = openSync(historyPath, 'r');
    const buf = Buffer.alloc(Math.min(TAIL, stat.size));
    readSync(fd, buf, 0, buf.length, start);
    closeSync(fd);
    for (const line of buf.toString('utf-8').split('\n').filter(l => l.trim())) {
      try {
        const entry = JSON.parse(line);
        if (entry.sessionId && entry.display) {
          displayMap.set(entry.sessionId, { display: entry.display, project: entry.project });
        }
      } catch {}
    }
  } catch {}

  // 1. Get terminal Claude PIDs with their CWDs
  const termPids = getTerminalClaudePids();
  const byCwd = {};
  if (termPids.length > 0) {
    try {
      if (isDocker) {
        const readScript = termPids.map(pid => `echo ${pid} $(readlink /proc/${pid}/cwd 2>/dev/null)`).join('; ');
        const out = execSync(`su - claude-user -c '${readScript}'`, { encoding: 'utf-8', timeout: 3000, shell: true });
        for (const line of out.split('\n').filter(Boolean)) {
          const parts = line.trim().split(/\s+/);
          const cwd = resolve(parts.slice(1).join(' '));
          (byCwd[cwd] = byCwd[cwd] || []).push(parts[0]);
        }
      } else {
        const out = execSync(`lsof -a -d cwd -F pn -p ${termPids.join(',')} 2>/dev/null`, { encoding: 'utf-8', timeout: 3000, shell: true });
        let curPid = null;
        for (const line of out.split('\n')) {
          if (line.startsWith('p')) curPid = line.slice(1);
          else if (line.startsWith('n') && curPid) {
            const cwd = resolve(line.slice(1));
            (byCwd[cwd] = byCwd[cwd] || []).push(curPid);
            curPid = null;
          }
        }
      }
    } catch {}
  }

  // 2. For each CWD group, find top N .jsonl files by mtime
  const result = new Map(); // sessionId → session object
  for (const [cwd, pids] of Object.entries(byCwd)) {
    const projectId = resolve(cwd).replace(/[\\\/.:]/g, '-');
    const projectDir = join(projectsDir, projectId);
    try {
      const files = readdirSync(projectDir)
        .filter(f => f.endsWith('.jsonl') && !f.startsWith('agent-'))
        .map(f => {
          const id = f.replace('.jsonl', '');
          const st = statSync(join(projectDir, f));
          return { id, size: st.size, updatedAt: st.mtimeMs };
        })
        .filter(f => f.size > 0)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, pids.length);

      for (const f of files) {
        const meta = displayMap.get(f.id) || {};
        result.set(f.id, {
          id: f.id,
          size: f.size,
          updatedAt: f.updatedAt,
          display: meta.display || null,
          project: meta.project || cwd,
        });
      }
    } catch {}
  }

  // 3. Also include relay-managed sessions from the active map
  for (const [sid] of active) {
    if (result.has(sid)) continue;
    // Find the session file — prefer WORK_DIR project dir, then search all
    const primaryProjectId = resolve(WORK_DIR).replace(/[\\\/.:]/g, '-');
    let found = false;
    // Try WORK_DIR first (FIXED_SESSION always spawns in WORK_DIR)
    try {
      const fp = join(projectsDir, primaryProjectId, sid + '.jsonl');
      const st = statSync(fp);
      if (st.size > 0) {
        const meta = displayMap.get(sid) || {};
        result.set(sid, {
          id: sid,
          size: st.size,
          updatedAt: st.mtimeMs,
          display: meta.display || null,
          project: meta.project || WORK_DIR,
        });
        found = true;
      }
    } catch {}
    // Fallback: search all project dirs
    if (!found) {
      try {
        for (const dir of readdirSync(projectsDir)) {
          const fp = join(projectsDir, dir, sid + '.jsonl');
          try {
            const st = statSync(fp);
            if (st.size > 0) {
              const meta = displayMap.get(sid) || {};
              result.set(sid, {
                id: sid,
                size: st.size,
                updatedAt: st.mtimeMs,
                display: meta.display || null,
                project: meta.project || dir.replace(/^-/, '/').replace(/-/g, '/'),
              });
              break;
            }
          } catch {}
        }
      } catch {}
    }
  }

  const sessions = [...result.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  console.log(`[sessions] detected ${Object.keys(byCwd).length} CWD groups, ${termPids.length} terminal PIDs → ${sessions.length} sessions`);
  return sessions;
}

let _sessionsRefreshing = false;

/**
 * Rebuild the active-session snapshot on a background tick, never on the caller's
 * stack. The build runs synchronous ps/lsof/statSync over the whole session tree;
 * doing it inside an HTTP handler is what let a single slow cold I/O wedge the
 * /v2/claude/sessions + /v1/sessions endpoints after a reboot. Deduped so at most
 * one rebuild is in flight. See decision.md 2026-05-30.
 */
function _scheduleSessionsRefresh() {
  if (_sessionsRefreshing) return;
  _sessionsRefreshing = true;
  setImmediate(() => {
    try {
      _sessionsCache = _buildActiveSessions();
      _sessionsCacheTs = Date.now();
    } catch (e) {
      console.log(`[sessions] background refresh failed: ${e.message}`);
    } finally {
      _sessionsRefreshing = false;
    }
  });
}

/**
 * List truly active sessions (cached). Stale-while-revalidate: a fresh snapshot
 * is returned directly; a stale one is returned immediately while a refresh is
 * kicked off in the background, so the caller (an HTTP handler) never blocks on
 * the heavy synchronous build. Only a true cold start (no snapshot yet) builds
 * synchronously — startup warm-up (warmActiveSessions) makes that happen off the
 * request path so the first real request already finds a snapshot.
 */
export function listActiveSessions() {
  const now = Date.now();
  if (_sessionsCache && (now - _sessionsCacheTs) < SESSIONS_CACHE_TTL) return _sessionsCache;
  if (_sessionsCache) {
    _scheduleSessionsRefresh();   // stale → serve now, refresh off the request path
    return _sessionsCache;
  }
  // Cold start: build once so the first response isn't empty.
  _sessionsCache = _buildActiveSessions();
  _sessionsCacheTs = Date.now();
  return _sessionsCache;
}

/** Warm the session cache off the request path (call once at server startup). */
export function warmActiveSessions() {
  _scheduleSessionsRefresh();
}

// ─── listAllProjects() ──────────────────────────────────────────────────────

/**
 * List all projects that have Claude sessions.
 */
export function listAllProjects() {
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
  const projectsDir = join(claudeDir, 'projects');
  try {
    return readdirSync(projectsDir)
      .filter(d => {
        try { return statSync(join(projectsDir, d)).isDirectory(); } catch { return false; }
      })
      .map(d => {
        // Convert project ID back to path: -workspace → /workspace
        const path = d.replace(/^-/, '/').replace(/-/g, '/');
        const sessionCount = readdirSync(join(projectsDir, d))
          .filter(f => f.endsWith('.jsonl')).length;
        return { id: d, path, sessionCount };
      })
      .filter(p => p.sessionCount > 0);
  } catch {
    return [];
  }
}

// ─── Startup: collect orphans ───────────────────────────────────────────────
// Run on import — actual resume happens in registerClaudeAPI when io is available.
collectOrphans();
