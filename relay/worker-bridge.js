/**
 * worker-bridge.js — Worker connection manager.
 *
 * Handles:
 * 1. Worker Socket.IO connection registration & heartbeat
 * 2. Spawn dispatch to workers
 * 3. stdout/stderr/exit relay from workers → phone via Socket.IO rooms
 * 4. Worker selection (load balancing, type preference)
 * 5. Session→worker mapping
 *
 * Worker Protocol:
 *   Worker → Relay: worker:register, worker:ready, worker:stdout,
 *                   worker:stderr, worker:exit, worker:heartbeat
 *   Relay → Worker: worker:spawn, worker:send, worker:interrupt,
 *                   worker:stop, worker:ack
 */

import {
  active,
  sessionErrors,
  logError,
  maybePushFallback,
  bufferEvent,
  persistActive,
  markOwned,
  bustSessionsCache,
  SYSTEM_SESSION_ID,
  WORK_DIR,
} from './relay-core.js';
import { sendPush } from './push.js';

// ─── State ──────────────────────────────────────────────────────────────────

/** Connected workers: workerId → { socket, type, cwd, capabilities, activeSessions, load, lastHeartbeat } */
const workers = new Map();

/** Session→worker mapping: sessionId → workerId */
const sessionWorkerMap = new Map();

/** Heartbeat timeout (ms) — if no heartbeat in this window, consider worker dead */
const HEARTBEAT_TIMEOUT = 60_000;

/** Max sessions per worker (default, overridden by worker capabilities) */
const DEFAULT_MAX_SESSIONS = 4;

/** Reference to io, set on first handleWorkerConnection call */
let _io = null;

/** Callbacks to fire when a worker registers (for heartbeat boot, etc.) */
const _onWorkerRegisterCallbacks = [];
export function onWorkerRegister(fn) { _onWorkerRegisterCallbacks.push(fn); }

// ─── Worker connection handler ──────────────────────────────────────────────

/**
 * Called when a worker socket connects. Sets up all event listeners.
 * @param {import('socket.io').Socket} socket
 * @param {import('socket.io').Server} io
 */
export function handleWorkerConnection(socket, io) {
  _io = io;
  let workerId = null;

  // ── worker:register ──
  socket.on('worker:register', (data) => {
    workerId = data.workerId;
    if (!workerId) {
      console.error('[worker-bridge] register missing workerId');
      return;
    }

    workers.set(workerId, {
      socket,
      type: data.type || 'docker',       // 'docker' | 'mac'
      cwd: data.cwd || WORK_DIR,
      capabilities: data.capabilities || {},
      activeSessions: [],
      load: 0,
      lastHeartbeat: Date.now(),
      registeredAt: Date.now(),
    });

    console.log(`[worker-bridge] registered: ${workerId} type=${data.type} cwd=${data.cwd}`);
    socket.emit('worker:ack', { workerId, registered: true });
    for (const fn of _onWorkerRegisterCallbacks) { try { fn(workerId); } catch {} }
  });

  // ── worker:ready ──
  socket.on('worker:ready', (data) => {
    const wid = data.workerId || workerId;
    const worker = workers.get(wid);
    if (worker) {
      worker.lastHeartbeat = Date.now();
      console.log(`[worker-bridge] ready: ${wid}`);
    }
  });

  // ── worker:heartbeat ──
  socket.on('worker:heartbeat', (data) => {
    const wid = data.workerId || workerId;
    const worker = workers.get(wid);
    if (!worker) return;
    worker.lastHeartbeat = Date.now();
    worker.activeSessions = data.activeSessions || [];
    worker.load = data.load ?? worker.activeSessions.length;
  });

  // ── worker:stdout — parsed JSONL event from Claude on worker ──
  socket.on('worker:stdout', (data) => {
    const { sessionId, data: parsed } = data;
    if (!sessionId || !parsed) return;

    const now = Date.now();

    // Log non-assistant events for debugging
    if (parsed.type && parsed.type !== 'assistant' && parsed.type !== 'stream_event') {
      console.log(`[worker:${sessionId.slice(0, 8)}] event: ${parsed.type}${parsed.subtype ? '/' + parsed.subtype : ''}`);
    }

    // Context compaction notification
    if (parsed.type === 'system' && (parsed.subtype === 'compact_boundary' || /compact/i.test(parsed.subtype || '') || /compact/i.test(parsed.message || ''))) {
      const compactData = { sessionId, ts: now };
      io.to(`direct:${sessionId}`).emit('claude-compact', compactData);
      bufferEvent(sessionId, 'claude-compact', compactData);
    }

    // Permission request — no push, phone only cares about session lifecycle

    // Emit to phone room
    const outputData = { sessionId, data: parsed, ts: now };
    const room = io.sockets.adapter.rooms.get(`direct:${sessionId}`);
    const roomSize = room ? room.size : 0;
    console.log(`[worker:${sessionId.slice(0, 8)}] emit claude-output type=${parsed.type} room_size=${roomSize}`);
    io.to(`direct:${sessionId}`).emit('claude-output', outputData);
    bufferEvent(sessionId, 'claude-output', outputData);

    // Push fallback for assistant text when no clients watching
    if (parsed.type === 'assistant') {
      const textBlocks = (parsed.message?.content || []).filter(b => b.type === 'text' && b.text).map(b => b.text);
      if (textBlocks.length > 0) maybePushFallback(sessionId, io, textBlocks.join(' '));
    } else if (parsed.type === 'result') {
      maybePushFallback(sessionId, io, `Task ${parsed.subtype || 'completed'}`);
    }
  });

  // ── worker:stderr ──
  socket.on('worker:stderr', (data) => {
    const { sessionId, text } = data;
    if (!sessionId || !text) return;

    console.error(`[worker:${sessionId.slice(0, 8)}] stderr: ${text}`);
    logError(sessionId, 'stderr', text);
    sessionErrors.set(sessionId, { text: text.slice(0, 200), ts: Date.now() });

    const errData = { sessionId, text };
    io.to(`direct:${sessionId}`).emit('claude-error', errData);
    bufferEvent(sessionId, 'claude-error', errData);
  });

  // ── worker:exit ──
  socket.on('worker:exit', (data) => {
    const { sessionId, code, signal } = data;
    if (!sessionId) return;

    console.log(`[worker:${sessionId.slice(0, 8)}] exit code=${code} signal=${signal}`);
    logError(sessionId, 'exit', `code=${code} signal=${signal}`);

    const exitData = { sessionId, code, signal };
    io.to(`direct:${sessionId}`).emit('claude-exit', exitData);
    bufferEvent(sessionId, 'claude-exit', exitData);

    // Clean up session tracking
    active.delete(sessionId);
    sessionWorkerMap.delete(sessionId);
    persistActive();
    bustSessionsCache();

    // Push notification
    sendPush(
      'Session Complete',
      `Session ${sessionId.slice(0, 8)} exited (code=${code})`,
      { type: 'session-exit', sessionId, code, signal, tag: `exit-${sessionId.slice(0, 8)}` }
    ).catch(() => {});

    // Auto-respawn system session after 10s
    if (sessionId === SYSTEM_SESSION_ID) {
      console.log('[worker-bridge] System session exited — will respawn in 10s');
      setTimeout(() => {
        dispatchSpawn(io, { sessionId: SYSTEM_SESSION_ID });
      }, 10_000);
    }
  });

  // ── disconnect ──
  socket.on('disconnect', () => {
    if (!workerId) return;
    const worker = workers.get(workerId);
    if (!worker) return;

    console.log(`[worker-bridge] disconnected: ${workerId}`);

    // Mark all sessions owned by this worker as orphaned
    for (const [sid, wid] of sessionWorkerMap) {
      if (wid === workerId) {
        console.log(`[worker-bridge] orphaned session: ${sid.slice(0, 8)} (worker ${workerId})`);
        logError(sid, 'worker_disconnect', `Worker ${workerId} disconnected`);
        sessionErrors.set(sid, { text: `Worker disconnected: ${workerId}`, ts: Date.now() });
        sessionWorkerMap.delete(sid);
        // Keep in active map so UI still shows it — it's orphaned, not dead
      }
    }

    workers.delete(workerId);
    bustSessionsCache();
  });
}

// ─── Worker selection ───────────────────────────────────────────────────────

/**
 * Select the best available worker.
 * @param {{ preferType?: string }} options
 * @returns {{ workerId: string, worker: object } | null}
 */
export function selectWorker(options = {}) {
  const { preferType } = options;
  const now = Date.now();
  let best = null;
  let bestScore = -Infinity;

  for (const [wid, worker] of workers) {
    // Skip dead workers (no heartbeat in HEARTBEAT_TIMEOUT)
    if ((now - worker.lastHeartbeat) > HEARTBEAT_TIMEOUT) {
      console.log(`[worker-bridge] skipping stale worker: ${wid} (last heartbeat ${Math.round((now - worker.lastHeartbeat) / 1000)}s ago)`);
      continue;
    }

    // Skip disconnected sockets
    if (!worker.socket.connected) continue;

    const maxSessions = worker.capabilities.maxSessions || DEFAULT_MAX_SESSIONS;
    const currentLoad = worker.activeSessions.length;

    // Skip full workers
    if (currentLoad >= maxSessions) continue;

    // Score = remaining capacity
    let score = maxSessions - currentLoad;

    // Mac workers get +100 preference bonus
    if (worker.type === 'mac') score += 100;

    // Type preference bonus
    if (preferType && worker.type === preferType) score += 50;

    if (score > bestScore) {
      bestScore = score;
      best = { workerId: wid, worker };
    }
  }

  return best;
}

// ─── Dispatch functions ─────────────────────────────────────────────────────

/**
 * Send a spawn command to the best available worker.
 * @param {import('socket.io').Server} io
 * @param {{ sessionId: string, resumeFrom?: string, model?: string, systemPrompt?: string, cwd?: string, preferType?: string }} params
 * @returns {{ ok: boolean, workerId?: string, error?: string }}
 */
export function dispatchSpawn(io, params) {
  _io = io;
  const { sessionId, resumeFrom, model, systemPrompt, cwd, preferType } = params;

  const selected = selectWorker({ preferType });
  if (!selected) {
    logError(sessionId, 'dispatch', 'No available workers');
    return { ok: false, error: 'no_available_workers' };
  }

  const { workerId, worker } = selected;

  // Track the session→worker mapping
  sessionWorkerMap.set(sessionId, workerId);

  // Track in active map (no local process — worker handles it)
  active.set(sessionId, {
    process: null,
    cwd: cwd || worker.cwd || WORK_DIR,
    startedAt: Date.now(),
    workerId,
    remote: true,
  });
  markOwned(sessionId);
  persistActive();
  bustSessionsCache();

  // Emit spawn to the worker
  worker.socket.emit('worker:spawn', {
    sessionId,
    resumeFrom,
    model,
    systemPrompt,
    cwd: cwd || worker.cwd,
  });

  console.log(`[worker-bridge] dispatched spawn: session=${sessionId.slice(0, 8)} → worker=${workerId}`);
  return { ok: true, workerId };
}

/**
 * Forward a user message to the worker owning a session.
 * @param {string} sessionId
 * @param {string} message
 * @returns {{ ok: boolean, error?: string }}
 */
export function dispatchSend(sessionId, message) {
  const workerId = sessionWorkerMap.get(sessionId);
  if (!workerId) return { ok: false, error: 'no_worker_for_session' };

  const worker = workers.get(workerId);
  if (!worker || !worker.socket.connected) {
    return { ok: false, error: 'worker_disconnected' };
  }

  worker.socket.emit('worker:send', { sessionId, message });
  return { ok: true };
}

/**
 * Forward an interrupt to the worker owning a session.
 * @param {string} sessionId
 * @returns {{ ok: boolean, error?: string }}
 */
export function dispatchInterrupt(sessionId) {
  const workerId = sessionWorkerMap.get(sessionId);
  if (!workerId) return { ok: false, error: 'no_worker_for_session' };

  const worker = workers.get(workerId);
  if (!worker || !worker.socket.connected) {
    return { ok: false, error: 'worker_disconnected' };
  }

  worker.socket.emit('worker:interrupt', { sessionId });
  console.log(`[worker-bridge] interrupt: session=${sessionId.slice(0, 8)} → worker=${workerId}`);
  return { ok: true };
}

/**
 * Forward a stop to the worker owning a session.
 * @param {string} sessionId
 * @returns {{ ok: boolean, error?: string }}
 */
export function dispatchStop(sessionId) {
  const workerId = sessionWorkerMap.get(sessionId);
  if (!workerId) return { ok: false, error: 'no_worker_for_session' };

  const worker = workers.get(workerId);
  if (!worker || !worker.socket.connected) {
    return { ok: false, error: 'worker_disconnected' };
  }

  worker.socket.emit('worker:stop', { sessionId });
  console.log(`[worker-bridge] stop: session=${sessionId.slice(0, 8)} → worker=${workerId}`);

  // Clean up immediately (worker will confirm via worker:exit)
  sessionWorkerMap.delete(sessionId);
  active.delete(sessionId);
  persistActive();
  bustSessionsCache();

  return { ok: true };
}

// ─── Query functions ────────────────────────────────────────────────────────

/**
 * Check if any workers are connected and alive.
 * @returns {boolean}
 */
export function hasConnectedWorkers() {
  const now = Date.now();
  for (const [, worker] of workers) {
    if (worker.socket.connected && (now - worker.lastHeartbeat) <= HEARTBEAT_TIMEOUT) {
      return true;
    }
  }
  return false;
}

/**
 * Return the workers map (for diagnostics/status endpoints).
 * @returns {Map}
 */
export function getWorkers() {
  return workers;
}

/**
 * Return the session→worker map (for diagnostics).
 * @returns {Map<string, string>}
 */
export function getSessionWorkerMap() {
  return sessionWorkerMap;
}

// ─── Periodic: prune stale workers ──────────────────────────────────────────

setInterval(() => {
  const now = Date.now();
  for (const [wid, worker] of workers) {
    if (!worker.socket.connected || (now - worker.lastHeartbeat) > HEARTBEAT_TIMEOUT * 2) {
      console.log(`[worker-bridge] pruning stale worker: ${wid}`);
      // Orphan its sessions
      for (const [sid, mappedWid] of sessionWorkerMap) {
        if (mappedWid === wid) {
          logError(sid, 'worker_stale', `Worker ${wid} timed out`);
          sessionWorkerMap.delete(sid);
        }
      }
      workers.delete(wid);
    }
  }
}, 30_000);
