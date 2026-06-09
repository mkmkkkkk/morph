/**
 * index.js — Morph Worker entry point.
 *
 * ⚠️  ARCHITECTURE LOCKED (2026-04-05) — 能不改就不要改 ⚠️
 * Dumb PTY relay: spawn Claude in PTY, buffer output, forward raw text to relay.
 * Matches morph-claude.mjs (Mac wrapper) pattern. NO JSONL parsing.
 *
 * Usage: RELAY_URL=http://relay:3001 node index.js
 */

import 'dotenv/config';
import { io } from 'socket.io-client';
import { resolve } from 'path';
import { config } from './config.js';
import {
  spawnClaude,
  sendMessage,
  sendInterrupt,
  stopSession,
  getScrollback,
  activeSessions,
} from './executor.js';

// Map sessionId → synthetic TTY name for terminal registration
const sessionTTYs = new Map();

// ─── Connect to Relay ────────────────────────────────────────────────────────

console.log(`[worker] connecting to ${config.relayUrl} as ${config.workerId} (${config.workerType})`);

const socket = io(config.relayUrl, {
  path: config.socketPath,
  transports: ['websocket'],
  auth: {
    clientType: 'worker',
    token: config.workerToken,
    workerId: config.workerId,
  },
  reconnection: true,
  reconnectionDelay: 2000,
  reconnectionDelayMax: 30000,
  reconnectionAttempts: Infinity,
});

// ─── Connection lifecycle ────────────────────────────────────────────────────

socket.on('connect', () => {
  console.log(`[worker] connected (socketId=${socket.id})`);

  // Register with relay
  socket.emit('worker:register', {
    workerId: config.workerId,
    type: config.workerType,
    cwd: config.workDir,
    capabilities: { maxSessions: config.maxSessions },
  });

  // Re-register active sessions as terminals on reconnect
  for (const [sessionId, tty] of sessionTTYs) {
    const session = activeSessions.get(sessionId);
    if (!session) continue;
    const projectId = resolve(session.cwd).replace(/[\\\/.:]/g, '-');
    socket.emit('terminal-register', {
      tty,
      sessionId,
      projectId,
      cwd: session.cwd,
      pid: session.pty?.pid,
    });
    console.log(`[worker] re-registered terminal tty=${tty} session=${sessionId.slice(0, 8)}`);

    // Push scrollback on reconnect so relay can do JSONL text matching (cap 1MB)
    const SCROLLBACK_CAP = 1024 * 1024;
    const fullBuf = getScrollback(sessionId);
    const buf = fullBuf.length > SCROLLBACK_CAP ? fullBuf.slice(-SCROLLBACK_CAP) : fullBuf;
    if (buf.length > 100) {
      socket.emit('terminal-output', {
        tty,
        type: 'pty',
        text: buf,
        scrollback: true,
        ts: Date.now(),
      });
    }
  }
});

socket.on('worker:ack', (data) => {
  console.log(`[worker] registered: workerId=${data.workerId}`);
  socket.emit('worker:ready', { workerId: config.workerId });
});

socket.on('connect_error', (err) => {
  console.error(`[worker] connect_error: ${err.message}`);
});

socket.on('disconnect', (reason) => {
  console.log(`[worker] disconnected: ${reason}`);
});

// ─── Relay commands ──────────────────────────────────────────────────────────

socket.on('worker:spawn', (data) => {
  const { sessionId, resumeFrom, model, systemPrompt, cwd } = data;
  console.log(`[worker] spawn request: session=${sessionId.slice(0, 8)} resume=${!!resumeFrom}`);

  // Check capacity
  if (activeSessions.size >= config.maxSessions) {
    console.error(`[worker] at capacity (${activeSessions.size}/${config.maxSessions}), rejecting spawn`);
    socket.emit('worker:exit', { sessionId, code: 1, signal: null });
    return;
  }

  try {
    const workDir = cwd || config.workDir;
    const syntheticTTY = `docker-${sessionId.slice(0, 8)}`;
    const projectId = resolve(workDir).replace(/[\\\/.:]/g, '-');
    sessionTTYs.set(sessionId, syntheticTTY);

    spawnClaude({ sessionId, resumeFrom, model, systemPrompt, cwd }, {
      // Raw PTY output → forward to relay as terminal-output (same as morph-claude.mjs)
      onData: (text) => {
        socket.emit('terminal-output', {
          tty: syntheticTTY,
          type: 'pty',
          text,
          ts: Date.now(),
        });
      },
      onExit: (code) => {
        socket.emit('worker:exit', { sessionId, code, signal: null });
        socket.emit('terminal-deregister', { tty: syntheticTTY });
        sessionTTYs.delete(sessionId);
        console.log(`[worker] deregistered terminal tty=${syntheticTTY}`);
      },
      onError: (err) => {
        socket.emit('worker:exit', { sessionId, code: 1, signal: null });
        socket.emit('terminal-deregister', { tty: syntheticTTY });
        sessionTTYs.delete(sessionId);
      },
    });

    // Register as terminal so sessions appear in layout
    socket.emit('terminal-register', {
      tty: syntheticTTY,
      sessionId,
      projectId,
      cwd: workDir,
      pid: activeSessions.get(sessionId)?.pty?.pid,
    });
    console.log(`[worker] registered terminal tty=${syntheticTTY} session=${sessionId.slice(0, 8)}`);

  } catch (err) {
    console.error(`[worker] failed to spawn session ${sessionId.slice(0, 8)}: ${err.message}`);
    socket.emit('worker:exit', { sessionId, code: 1, signal: null });
  }
});

// Phone → terminal input (raw text, same as morph-claude.mjs remote-message)
socket.on('worker:send', (data) => {
  const { sessionId, message, raw } = data;
  const result = sendMessage(sessionId, message, { raw });
  if (result.error) {
    console.error(`[worker] send failed for ${sessionId.slice(0, 8)}: ${result.error}`);
  }
});

socket.on('worker:interrupt', (data) => {
  const { sessionId } = data;
  console.log(`[worker] interrupt: session=${sessionId.slice(0, 8)}`);
  const result = sendInterrupt(sessionId);
  if (result.error) {
    console.error(`[worker] interrupt failed for ${sessionId.slice(0, 8)}: ${result.error}`);
  }
});

socket.on('worker:stop', (data) => {
  const { sessionId } = data;
  console.log(`[worker] stop: session=${sessionId.slice(0, 8)}`);
  const result = stopSession(sessionId);
  if (result.error) {
    console.error(`[worker] stop failed for ${sessionId.slice(0, 8)}: ${result.error}`);
  }
  const tty = sessionTTYs.get(sessionId);
  if (tty) {
    socket.emit('terminal-deregister', { tty });
    sessionTTYs.delete(sessionId);
  }
});

// Relay requests scrollback (phone reconnect)
socket.on('request-scrollback', (data) => {
  const { tty } = data || {};
  if (!tty) return;
  // Find session by TTY
  for (const [sessionId, mappedTTY] of sessionTTYs) {
    if (mappedTTY === tty) {
      const fullBuf = getScrollback(sessionId);
      const capBuf = fullBuf.length > 1024 * 1024 ? fullBuf.slice(-1024 * 1024) : fullBuf;
      if (capBuf.length > 0) {
        socket.emit('terminal-output', {
          tty,
          type: 'pty',
          text: capBuf,
          scrollback: true,
          ts: Date.now(),
        });
        console.log(`[worker] scrollback sent: tty=${tty} ${capBuf.length} bytes`);
      }
      break;
    }
  }
});

// ─── Heartbeat ───────────────────────────────────────────────────────────────

const HEARTBEAT_INTERVAL = 30_000;

const heartbeatTimer = setInterval(() => {
  if (!socket.connected) return;
  socket.emit('worker:heartbeat', {
    workerId: config.workerId,
    activeSessions: Array.from(activeSessions.keys()),
    load: activeSessions.size,
  });
}, HEARTBEAT_INTERVAL);

// ─── Graceful shutdown ──────────────────────────────────────────────────────

function shutdown(signal) {
  console.log(`[worker] ${signal} received, shutting down...`);
  clearInterval(heartbeatTimer);

  for (const [sessionId] of activeSessions) {
    console.log(`[worker] stopping session ${sessionId.slice(0, 8)}`);
    stopSession(sessionId);
    const tty = sessionTTYs.get(sessionId);
    if (tty) {
      socket.emit('terminal-deregister', { tty });
      sessionTTYs.delete(sessionId);
    }
  }

  socket.disconnect();
  console.log('[worker] shutdown complete');
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
