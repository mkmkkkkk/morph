#!/usr/bin/env node
/**
 * morph-claude — PTY wrapper for Claude Code.
 *
 * ⚠️  ARCHITECTURE LOCKED (2026-04-05) — 能不改就不要改 ⚠️
 * 这是 Morph 唯一可行的架构，其他方案全部失败。小修改可以，大改绝对不许。
 * 改之前必须 review decision.md 和 SPATIAL-GRID-DESIGN.md。
 *
 * Dumb relay: spawns Claude in a PTY, buffers ALL output, forwards to phone.
 * Phone = terminal mirror. Whatever this terminal shows, phone shows.
 *
 * 不做的事（全部证伪）：session 检测、JSONL 解析、TUI 解析、fs.watch、屏幕文字匹配
 *
 * Usage: morph-claude [--cwd /path/to/project] [--docker] [claude args...]
 */

import { spawn, execSync as _execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { appendFileSync, readFileSync, existsSync, watch as fsWatch } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

// ── Debug logging ──
const LOG_FILE = '/tmp/morph-wrapper.log';
function dbg(msg) {
  const ts = new Date().toISOString().slice(11, 23);
  try { appendFileSync(LOG_FILE, `[${ts}] ${msg}\n`); } catch {}
}

// ── Parse args ──
const rawArgs = process.argv.slice(2);
let CWD = process.cwd();
const cwdIdx = rawArgs.indexOf('--cwd');
if (cwdIdx !== -1 && rawArgs[cwdIdx + 1]) {
  CWD = resolve(rawArgs[cwdIdx + 1]);
  rawArgs.splice(cwdIdx, 2);
}
let DOCKER_MODE = false;
let DOCKER_CONTAINER = 'claude-sandbox';
let DOCKER_CWD = '/workspace';
const dockerIdx = rawArgs.indexOf('--docker');
if (dockerIdx !== -1) {
  DOCKER_MODE = true;
  rawArgs.splice(dockerIdx, 1);
  const dcIdx = rawArgs.indexOf('--docker-container');
  if (dcIdx !== -1 && rawArgs[dcIdx + 1]) {
    DOCKER_CONTAINER = rawArgs[dcIdx + 1];
    rawArgs.splice(dcIdx, 2);
  }
  const dwIdx = rawArgs.indexOf('--docker-cwd');
  if (dwIdx !== -1 && rawArgs[dwIdx + 1]) {
    DOCKER_CWD = rawArgs[dwIdx + 1];
    rawArgs.splice(dwIdx, 2);
  }
}
let WRAPPER_ONLY = false;
const woIdx = rawArgs.indexOf('--wrapper-only');
if (woIdx !== -1) { WRAPPER_ONLY = true; rawArgs.splice(woIdx, 1); }
for (const f of ['-d', '--dangerously-skip-permissions']) {
  const i = rawArgs.indexOf(f);
  if (i !== -1) rawArgs.splice(i, 1);
}
const userArgs = rawArgs;

// ── Deterministic session ID ──
// Old behaviour: spawn claude, then poll project dir mtimes to guess which
// JSONL belongs to this pane. Races with concurrent claude starts in the same
// project → two wrappers claim the same JSONL → relay dedup logs +
// wrong-session bug in Morph.
// New behaviour: own the sessionId upfront. Either pick up an explicit
// --session-id / --resume <uuid> from userArgs, or generate a fresh UUID and
// inject --session-id <uuid> into the claude argv. JSONL filename is now
// known before claude even spawns, so registerWithRelay can report it on
// the first connect.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
let _discoveredSessionId = null;
let INJECT_SESSION_ID = false;
{
  const sidIdx = userArgs.indexOf('--session-id');
  if (sidIdx !== -1 && UUID_RE.test(userArgs[sidIdx + 1] || '')) {
    _discoveredSessionId = userArgs[sidIdx + 1];
  } else {
    for (const flag of ['--resume', '-r']) {
      const i = userArgs.indexOf(flag);
      if (i !== -1 && UUID_RE.test(userArgs[i + 1] || '')) {
        _discoveredSessionId = userArgs[i + 1];
        break;
      }
    }
    // Fresh new session (no --resume/--continue/--session-id) → generate + inject.
    // Skip for interactive --resume (no UUID) and --continue — those need discovery.
    if (!_discoveredSessionId) {
      const interactiveResume = userArgs.some((a, i) =>
        (a === '--resume' || a === '-r') && !UUID_RE.test(userArgs[i + 1] || '')
      );
      const hasContinue = userArgs.includes('--continue') || userArgs.includes('-c');
      if (!interactiveResume && !hasContinue) {
        _discoveredSessionId = randomUUID();
        INJECT_SESSION_ID = true;
      }
    }
  }
}

// ── Config ──
function _readTokenFile() {
  try { return readFileSync(join(homedir(), '.morph-token'), 'utf-8').trim(); } catch { return ''; }
}
const RELAY_URL = process.env.MORPH_RELAY_URL || 'http://localhost:3001';
const TOKEN = process.env.MORPH_TOKEN || _readTokenFile();
const PROJECT_ID = DOCKER_MODE
  ? DOCKER_CWD.replace(/[\\\/.:]/g, '-')
  : resolve(CWD).replace(/[\\\/.:]/g, '-');

// ── Proxy handling ──
const PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy'];
const _savedProxy = {};
for (const k of PROXY_KEYS) {
  if (process.env[k]) _savedProxy[k] = process.env[k];
  delete process.env[k];
}
if (Object.keys(_savedProxy).length) {
  dbg(`proxy: saved ${JSON.stringify(_savedProxy)} — cleared for direct Socket.IO`);
}

// ── Socket.IO ──
const require = createRequire(import.meta.url);
let ioModule;
try { ioModule = require('socket.io-client'); } catch {
  try { ioModule = require(join(resolve(import.meta.url.replace('file://', ''), '..', '..', 'relay', 'node_modules', 'socket.io-client'))); } catch {
    console.error('[morph] socket.io-client not found');
    process.exit(1);
  }
}
const { io } = ioModule;

// ── node-pty ──
let ptyModule;
try { ptyModule = require('node-pty'); } catch {
  try { ptyModule = require(join(resolve(import.meta.url.replace('file://', ''), '..', '..', 'cli', 'node_modules', 'node-pty'))); } catch {
    console.error('[morph] node-pty not found — falling back to stdio:inherit');
    ptyModule = null;
  }
}

function _resolveClaudeProxy() {
  if (process.env.CLAUDE_HTTPS_PROXY) return process.env.CLAUDE_HTTPS_PROXY;
  // Fallback: dedicated equal-lane mirror written by `vpn claude --equal-lane`.
  // NOTE NOT /tmp/vpn_claude_proxy — that legacy file is overwritten by
  // cmd_fix/cmd_full whenever the main lane re-elects a proxy.
  try {
    if (existsSync('/tmp/vpn_claude_equal_proxy')) {
      const v = readFileSync('/tmp/vpn_claude_equal_proxy', 'utf-8').trim();
      if (v) return v;
    }
  } catch {}
  return null;
}

function cleanEnv() {
  const env = { ...process.env, ..._savedProxy };
  delete env.CLAUDECODE;
  const claudeProxy = _resolveClaudeProxy();
  if (claudeProxy) {
    env.HTTP_PROXY = claudeProxy;
    env.HTTPS_PROXY = claudeProxy;
    env.http_proxy = claudeProxy;
    env.https_proxy = claudeProxy;
    env.ALL_PROXY = claudeProxy;
    env.all_proxy = claudeProxy;
    dbg(`proxy: CLAUDE_HTTPS_PROXY override → ${claudeProxy}`);
  }
  return env;
}

// ── State ──
let socket = null;
let _ptyProc = null;

// TTY detection
let myTTY = null;
try {
  const psOut = _execSync(`ps -p ${process.pid} -o tty=`, { encoding: 'utf-8', timeout: 1000 }).trim();
  if (psOut && psOut !== '??' && psOut !== '-') myTTY = psOut;
} catch {}
dbg(`tty: ${myTTY || 'unknown'}`);

// ── PTY output → relay (dumb pipe) ──
let _ptyBuffer = '';     // complete scrollback since launch
let _emitTimer = null;
let _emitPending = '';

function onPtyData(data) {
  const str = typeof data === 'string' ? data : data.toString('utf-8');
  _ptyBuffer += str;

  // Batch output to relay (50ms debounce)
  _emitPending += str;
  if (!_emitTimer) {
    _emitTimer = setTimeout(flushToRelay, 50);
  }
}

function flushToRelay() {
  _emitTimer = null;
  if (!_emitPending) return;
  if (!socket?.connected) {
    // Socket not ready — retry in 500ms, don't discard pending data
    _emitTimer = setTimeout(flushToRelay, 500);
    return;
  }
  socket.emit('terminal-output', {
    tty: myTTY,
    type: 'pty',
    text: _emitPending,
    ts: Date.now(),
  });
  _emitPending = '';
}

// ── Relay connection ──
function connectRelay() {
  socket = io(RELAY_URL, {
    path: '/v1/updates',
    auth: { token: TOKEN },
    transports: ['websocket'],
    reconnection: true,
    reconnectionDelay: 2000,
  });

  socket.on('connect', () => {
    dbg(`socket connected id=${socket.id}`);
    registerWithRelay();
    // Flush any PTY data that accumulated before socket connected
    if (_emitPending) {
      dbg(`flushing ${_emitPending.length} bytes queued before connect`);
      flushToRelay();
    }
    // Proactively push scrollback so relay can do JSONL text matching immediately
    // (eliminates dependency on relay's request-scrollback reaching us)
    // NOTE: 64KB cap — large messages (1MB+) kill the WebSocket connection before delivery
    const SCROLLBACK_CAP = 64 * 1024;
    if (_ptyBuffer.length > 100) {
      setTimeout(() => {
        if (socket?.connected && _ptyBuffer.length > 100) {
          const text = _ptyBuffer.length > SCROLLBACK_CAP
            ? _ptyBuffer.slice(-SCROLLBACK_CAP)
            : _ptyBuffer;
          socket.emit('terminal-output', {
            tty: myTTY,
            type: 'pty',
            text,
            scrollback: true,
            ts: Date.now(),
          });
          dbg(`pushed scrollback on connect: ${text.length} bytes (buf=${_ptyBuffer.length})`);
        }
      }, 3000); // Wait 3s for connection to stabilize and register to complete
    }
  });

  socket.on('disconnect', (reason) => {
    dbg(`socket disconnected: ${reason}`);
  });

  socket.on('remote-message', (data) => {
    dbg(`remote-message: ${JSON.stringify(data.message).slice(0,100)} raw=${!!data.raw}`);
    if (WRAPPER_ONLY && data.raw && data.message === '\x1b') {
      dbg('[wrapper-only] ESC received, exiting');
      if (socket) socket.disconnect();
      process.exit(0);
    }
    if (data.message && _ptyProc) {
      _ptyProc.write(data.raw ? data.message : data.message + '\r');
    }
  });

  socket.on('terminal-stop', () => {
    dbg('[socket] terminal-stop received');
    if (_ptyProc) _ptyProc.kill();
    if (socket) socket.disconnect();
    process.exit(0);
  });

  socket.on('terminal-interrupt', () => {
    dbg('[socket] terminal-interrupt received');
    if (_ptyProc) _ptyProc.write('\x03');
  });

  // Phone reconnected or wants full history
  socket.on('request-scrollback', () => {
    dbg(`scrollback requested (${_ptyBuffer.length} bytes)`);
    if (socket?.connected) {
      // 64KB cap — large messages kill the WebSocket connection
      const SCROLLBACK_CAP = 64 * 1024;
      const text = _ptyBuffer.length > SCROLLBACK_CAP
        ? _ptyBuffer.slice(-SCROLLBACK_CAP)
        : _ptyBuffer;
      socket.emit('terminal-output', {
        tty: myTTY,
        type: 'pty',
        text,
        scrollback: true,
        ts: Date.now(),
      });
    }
  });

  // Heartbeat
  setInterval(() => {
    if (!socket) return;
    if (socket.connected) {
      registerWithRelay();
    } else {
      dbg('heartbeat: not connected, forcing reconnect');
      socket.disconnect();
      socket.connect();
    }
  }, 30_000);
}

function registerWithRelay() {
  if (!socket) return;
  dbg(`register tty=${myTTY} cwd=${CWD} session=${_discoveredSessionId || 'none'}`);
  socket.emit('terminal-register', {
    tty: myTTY,
    cwd: CWD,
    pid: process.pid,
    projectId: PROJECT_ID,
    sessionId: _discoveredSessionId || undefined,
  });
}

// Resolve sessionId by reading Claude's own per-PID sidecar at
// `~/.claude/sessions/<claude_pid>.json`. Claude writes this file on every
// startup (fresh / --resume <uuid> / --resume picker / --continue), so it's
// a fully deterministic signal — no mtime guessing, no JSONL word matching,
// no race when multiple wrappers start in the same project.
//
// For --resume picker mode, the file's sessionId reflects the user's pick
// once they select it; fs.watch picks up that change and we re-register.
const WRAPPER_STARTED_AT = Date.now();
function discoverSessionId() {
  if (!_ptyProc?.pid) {
    dbg('[session] no pty pid yet, skipping sidecar discovery');
    return;
  }
  const claudePid = _ptyProc.pid;
  const sessionFile = join(homedir(), '.claude', 'sessions', `${claudePid}.json`);

  const readAndApply = () => {
    let data;
    try { data = JSON.parse(readFileSync(sessionFile, 'utf-8')); } catch { return; }
    // Reject stale data from PID reuse — claude writes a fresh `startedAt`
    // on each spawn, so anything written before this wrapper started is a
    // ghost from a previous process that happened to grab the same PID.
    if (data.startedAt && data.startedAt < WRAPPER_STARTED_AT - 5_000) return;
    if (!data.sessionId || !UUID_RE.test(data.sessionId)) return;
    if (data.sessionId === _discoveredSessionId) return;
    _discoveredSessionId = data.sessionId;
    dbg(`[session] from sidecar (pid=${claudePid}): ${_discoveredSessionId}`);
    registerWithRelay();
  };

  // Poll until the sidecar appears (claude writes it within a second or two),
  // then switch to fs.watch so picker selections / session rotations are
  // picked up automatically.
  let attempts = 0;
  const poll = setInterval(() => {
    if (attempts++ > 150) { clearInterval(poll); return; } // 30s ceiling
    if (!existsSync(sessionFile)) return;
    clearInterval(poll);
    readAndApply();
    try {
      const w = fsWatch(sessionFile, { persistent: false }, (event) => {
        if (event === 'change' || event === 'rename') readAndApply();
      });
      _ptyProc?.onExit?.(() => { try { w.close(); } catch {} });
    } catch (e) { dbg(`[session] fs.watch failed: ${e.message}`); }
  }, 200);
}

// SIGUSR1: force reconnect
process.on('SIGUSR1', () => {
  dbg('SIGUSR1 received — forcing reconnect');
  if (socket) { socket.disconnect(); socket.connect(); }
});

// ── Spawn Claude ──
function spawnClaude() {
  const args = ['--dangerously-skip-permissions', ...userArgs];
  if (INJECT_SESSION_ID && _discoveredSessionId) {
    args.push('--session-id', _discoveredSessionId);
    dbg(`[session] injecting --session-id ${_discoveredSessionId}`);
  }

  let spawnCmd, spawnArgs, spawnCwd, spawnEnv;
  if (DOCKER_MODE) {
    const dockerProxy = process.env.DOCKER_PROXY || 'http://host.docker.internal:27890';
    spawnCmd = 'docker';
    spawnArgs = [
      'exec', '-it',
      '-e', `HTTP_PROXY=${dockerProxy}`,
      '-e', `HTTPS_PROXY=${dockerProxy}`,
      '-w', DOCKER_CWD,
      '-u', 'claude-user',
      DOCKER_CONTAINER,
      'claude', ...args,
    ];
    spawnCwd = CWD;
    spawnEnv = { ...process.env };
    dbg(`[docker] container=${DOCKER_CONTAINER} cwd=${DOCKER_CWD} proxy=${dockerProxy}`);
  } else {
    spawnCmd = 'claude';
    spawnArgs = args;
    spawnCwd = CWD;
    spawnEnv = cleanEnv();
  }

  if (ptyModule) {
    const cols = process.stdout.columns || 80;
    const rows = process.stdout.rows || 24;

    const pty = ptyModule.spawn(spawnCmd, spawnArgs, {
      name: 'xterm-256color',
      cols, rows,
      cwd: spawnCwd,
      env: spawnEnv,
    });
    _ptyProc = pty;
    dbg(`[pty] pid=${pty.pid} cols=${cols} rows=${rows}`);

    pty.onData((data) => {
      process.stdout.write(data);
      onPtyData(data);
    });

    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', (data) => pty.write(data));

    process.stdout.on('resize', () => {
      pty.resize(process.stdout.columns || 80, process.stdout.rows || 24);
    });

    // Discover session ID from JSONL file changes
    discoverSessionId();

    pty.onExit(({ exitCode }) => {
      dbg(`[pty] exit code=${exitCode}`);
      _ptyProc = null;
      if (process.stdin.isTTY) try { process.stdin.setRawMode(false); } catch {}
      if (socket) socket.disconnect();
      process.exit(exitCode || 0);
    });
  } else {
    const proc = spawn(spawnCmd, spawnArgs, {
      cwd: spawnCwd,
      stdio: 'inherit',
      env: spawnEnv,
    });
    _ptyProc = proc;
    dbg(`[spawn] pid=${proc.pid}`);

    proc.on('exit', (code) => {
      _ptyProc = null;
      if (socket) socket.disconnect();
      process.exit(code || 0);
    });

    proc.on('error', (err) => {
      console.error(`[morph] failed to spawn claude: ${err.message}`);
      if (socket) socket.disconnect();
      process.exit(1);
    });
  }
}

// ── Entry point ──
dbg(`started: CWD=${CWD} tty=${myTTY} pty=${!!ptyModule} wrapperOnly=${WRAPPER_ONLY}`);
connectRelay();
if (WRAPPER_ONLY) {
  dbg('wrapper-only mode');
  console.log(`[morph] wrapper-only on ${myTTY} — ready`);
} else {
  spawnClaude();
}

process.on('SIGTERM', () => {
  dbg('SIGTERM');
  if (_ptyProc) { if (_ptyProc.kill) _ptyProc.kill(); }
  if (socket) socket.disconnect();
  process.exit(0);
});

process.on('SIGINT', () => {
  if (WRAPPER_ONLY) {
    if (socket) socket.disconnect();
    process.exit(0);
  }
});
