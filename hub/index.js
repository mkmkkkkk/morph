/**
 * morph-hub — Cloud heartbeat + cron scheduler for Morph relay
 *
 * Runs on AWS EC2 alongside OpenClaw. Monitors Mac relay health,
 * dispatches cron jobs, and sends push notifications when relay is down.
 *
 * Env vars:
 *   RELAY_URL      — Mac relay base URL (e.g. https://localhost)
 *   RELAY_TOKEN    — Bearer token for relay auth
 *   VAPID_PUBLIC   — VAPID public key (from relay)
 *   VAPID_PRIVATE  — VAPID private key (from relay)
 *   VAPID_CONTACT  — mailto: for VAPID (default: mailto:admin@example.com)
 *   HUB_PORT       — HTTP port (default: 3900)
 *   HUB_TOKEN      — Bearer token for hub API auth
 */

import { createServer } from 'http';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import webpush from 'web-push';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, 'data');
mkdirSync(DATA_DIR, { recursive: true });

// ─── Config ───
const RELAY_URL = process.env.RELAY_URL || '';
const RELAY_TOKEN = process.env.RELAY_TOKEN || '';
const HUB_PORT = parseInt(process.env.HUB_PORT) || 3900;
const HUB_TOKEN = process.env.HUB_TOKEN || '';
const VAPID_CONTACT = process.env.VAPID_CONTACT || 'mailto:admin@example.com';

// ─── VAPID setup ───
const VAPID_PUBLIC = process.env.VAPID_PUBLIC || '';
const VAPID_PRIVATE = process.env.VAPID_PRIVATE || '';
if (VAPID_PUBLIC && VAPID_PRIVATE) {
  webpush.setVapidDetails(VAPID_CONTACT, VAPID_PUBLIC, VAPID_PRIVATE);
  console.log('[hub] VAPID configured');
}

// ─── Push subscriptions (synced from relay) ───
const SUBS_PATH = join(DATA_DIR, 'push-subs.json');

function loadSubs() {
  try { return JSON.parse(readFileSync(SUBS_PATH, 'utf-8')); } catch { return []; }
}

function saveSubs(subs) {
  writeFileSync(SUBS_PATH, JSON.stringify(subs, null, 2));
}

async function sendPush(title, body, data = {}) {
  const subs = loadSubs();
  if (subs.length === 0) return { sent: 0, failed: 0 };
  const payload = JSON.stringify({ title, body, data, tag: data.tag || 'morph-hub' });
  let sent = 0, failed = 0;
  const expired = [];
  const results = await Promise.allSettled(subs.map(s => webpush.sendNotification(s, payload)));
  for (let i = 0; i < results.length; i++) {
    if (results[i].status === 'fulfilled') { sent++; }
    else {
      failed++;
      const code = results[i].reason?.statusCode;
      if (code === 404 || code === 410) expired.push(subs[i].endpoint);
    }
  }
  if (expired.length > 0) saveSubs(subs.filter(s => !expired.includes(s.endpoint)));
  return { sent, failed };
}

// ─── Heartbeat state ───
const STATE_PATH = join(DATA_DIR, 'state.json');

function loadState() {
  try { return JSON.parse(readFileSync(STATE_PATH, 'utf-8')); } catch {
    return { relayAlive: null, lastCheck: 0, lastAlive: 0, lastDown: 0, consecutiveFails: 0, alertSent: false };
  }
}

function saveState(s) {
  writeFileSync(STATE_PATH, JSON.stringify(s, null, 2));
}

// ─── Cron jobs (persistent) ───
const CRON_PATH = join(DATA_DIR, 'cron.json');

function loadCronJobs() {
  try { return JSON.parse(readFileSync(CRON_PATH, 'utf-8')); } catch { return []; }
}

function saveCronJobs(jobs) {
  writeFileSync(CRON_PATH, JSON.stringify(jobs, null, 2));
}

// ─── Relay API helper ───
// RELAY_URL is the primary relay (e.g. CF Worker for health checks).
// RELAY_DIRECT is for v2 API calls that need the actual Morph relay (not CF proxy).
const RELAY_DIRECT = process.env.RELAY_DIRECT || RELAY_URL;

async function relayFetch(path, opts = {}) {
  // v2 routes go to RELAY_DIRECT (actual Morph relay), others to RELAY_URL
  const base = path.startsWith('/v2/') ? RELAY_DIRECT : RELAY_URL;
  if (!base) throw new Error('RELAY_URL not configured');
  const url = `${base}${path}`;
  const resp = await fetch(url, {
    ...opts,
    headers: {
      'Authorization': `Bearer ${RELAY_TOKEN}`,
      'Content-Type': 'application/json',
      ...opts.headers,
    },
    signal: AbortSignal.timeout(10_000),
  });
  return resp;
}

// ─── Heartbeat check ───
async function heartbeatCheck() {
  const state = loadState();
  const now = Date.now();
  state.lastCheck = now;

  try {
    const resp = await relayFetch('/health');
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();

    // Relay is alive
    state.relayAlive = true;
    state.lastAlive = now;
    state.consecutiveFails = 0;

    // If was down, send recovery notification
    if (state.alertSent) {
      state.alertSent = false;
      const downMin = Math.round((now - state.lastDown) / 60000);
      console.log(`[heartbeat] Relay RECOVERED after ${downMin}m`);
      await sendPush('Relay Recovered', `Mac relay is back online (was down ${downMin}m)`, {
        type: 'heartbeat-recovery', tag: 'morph-heartbeat',
      }).catch(() => {});
    }

    console.log(`[heartbeat] OK — ${data.uptime ? `uptime: ${data.uptime.toFixed(0)}s` : `ts: ${data.timestamp || data.ts}`}`);
  } catch (err) {
    // Relay is down
    state.relayAlive = false;
    state.consecutiveFails++;
    if (state.consecutiveFails === 1) state.lastDown = now;

    console.log(`[heartbeat] FAIL #${state.consecutiveFails} — ${err.message}`);

    // Alert after 3 consecutive failures (15 min with 5min interval)
    if (state.consecutiveFails >= 3 && !state.alertSent) {
      state.alertSent = true;
      console.log('[heartbeat] Sending DOWN alert');
      await sendPush('Relay DOWN', `Mac relay unreachable for ${state.consecutiveFails} checks`, {
        type: 'heartbeat-down', tag: 'morph-heartbeat',
      }).catch(() => {});
    }
  }

  saveState(state);
}

// ─── Cron executor ───
const _cronTimers = new Map();

async function executeCronJob(job) {
  console.log(`[cron] Executing "${job.id}": ${job.action}`);
  try {
    if (job.action === 'relay-send') {
      // Send message to a relay session
      const resp = await relayFetch('/v2/claude/send', {
        method: 'POST',
        body: JSON.stringify({ sessionId: job.sessionId, message: job.message, cwd: job.cwd || '/workspace' }),
      });
      const data = await resp.json();
      console.log(`[cron] "${job.id}" result: ${JSON.stringify(data)}`);
    } else if (job.action === 'system-send') {
      // Send to system session
      const resp = await relayFetch('/v2/system/send', {
        method: 'POST',
        body: JSON.stringify({ message: job.message }),
      });
      const data = await resp.json();
      console.log(`[cron] "${job.id}" result: ${JSON.stringify(data)}`);
    } else if (job.action === 'push') {
      // Send a push notification
      await sendPush(job.title || 'Morph Cron', job.message, { type: 'cron', tag: `cron-${job.id}` });
    } else if (job.action === 'webhook') {
      // Call arbitrary URL
      await fetch(job.url, {
        method: job.method || 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: job.body ? JSON.stringify(job.body) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
    }
  } catch (err) {
    console.error(`[cron] "${job.id}" FAILED: ${err.message}`);
    // Notify on failure if configured
    if (job.notifyOnError) {
      await sendPush(`Cron Failed: ${job.id}`, err.message, { type: 'cron-error', tag: `cron-err-${job.id}` }).catch(() => {});
    }
  }
}

function startCronScheduler() {
  for (const [, handle] of _cronTimers) clearInterval(handle);
  _cronTimers.clear();

  const jobs = loadCronJobs();
  for (const job of jobs) {
    if (!job.enabled || !job.intervalMs) continue;
    console.log(`[cron] Scheduling "${job.id}": every ${job.intervalMs / 60000}m — action: ${job.action}`);
    const handle = setInterval(() => executeCronJob(job), job.intervalMs);
    _cronTimers.set(job.id, handle);
  }
  console.log(`[cron] ${_cronTimers.size} job(s) active`);
}

// ─── HTTP API ───
function authCheck(req) {
  if (!HUB_TOKEN) return true; // no auth if no token set
  const h = req.headers['authorization'] || '';
  return h === `Bearer ${HUB_TOKEN}`;
}

function jsonReply(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(data));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try { return JSON.parse(Buffer.concat(chunks).toString()); } catch { return {}; }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${HUB_PORT}`);
  const path = url.pathname;

  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': '*',
    });
    return res.end();
  }

  // Health (no auth)
  if (path === '/health') {
    return jsonReply(res, 200, { status: 'ok', uptime: process.uptime() });
  }

  // Auth check for everything else
  if (!authCheck(req)) return jsonReply(res, 401, { error: 'unauthorized' });

  // ─── Status ───
  if (path === '/status' && req.method === 'GET') {
    const state = loadState();
    return jsonReply(res, 200, {
      relay: {
        alive: state.relayAlive,
        lastCheck: state.lastCheck,
        lastAlive: state.lastAlive,
        consecutiveFails: state.consecutiveFails,
        alertSent: state.alertSent,
      },
      cron: { jobs: loadCronJobs(), active: _cronTimers.size },
      push: { subscriptions: loadSubs().length },
      uptime: process.uptime(),
    });
  }

  // ─── Heartbeat: force check ───
  if (path === '/heartbeat' && req.method === 'POST') {
    await heartbeatCheck();
    return jsonReply(res, 200, loadState());
  }

  // ─── Push subscriptions: sync from relay ───
  if (path === '/push/sync' && req.method === 'POST') {
    try {
      const resp = await relayFetch('/v2/push/subscriptions');
      if (resp.ok) {
        const data = await resp.json();
        if (data.subscriptions) {
          saveSubs(data.subscriptions);
          return jsonReply(res, 200, { ok: true, count: data.subscriptions.length });
        }
      }
      // Fallback: accept body directly
      const body = await readBody(req);
      if (body.subscriptions) {
        saveSubs(body.subscriptions);
        return jsonReply(res, 200, { ok: true, count: body.subscriptions.length });
      }
      return jsonReply(res, 400, { error: 'no subscriptions' });
    } catch (err) {
      return jsonReply(res, 500, { error: err.message });
    }
  }

  // ─── Push subscriptions: register directly ───
  if (path === '/push/register' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.subscription?.endpoint) return jsonReply(res, 400, { error: 'subscription.endpoint required' });
    const subs = loadSubs();
    const idx = subs.findIndex(s => s.endpoint === body.subscription.endpoint);
    if (idx >= 0) subs[idx] = body.subscription; else subs.push(body.subscription);
    saveSubs(subs);
    return jsonReply(res, 200, { ok: true, total: subs.length });
  }

  // ─── Push: test ───
  if (path === '/push/test' && req.method === 'POST') {
    const result = await sendPush('Hub Test', 'Push from morph-hub on AWS', { type: 'test', tag: 'hub-test' });
    return jsonReply(res, 200, result);
  }

  // ─── Cron: list ───
  if (path === '/cron' && req.method === 'GET') {
    return jsonReply(res, 200, { jobs: loadCronJobs() });
  }

  // ─── Cron: create/update ───
  if (path === '/cron' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body.id || !body.action || !body.intervalMs) {
      return jsonReply(res, 400, { error: 'id, action, intervalMs required' });
    }
    const jobs = loadCronJobs();
    const idx = jobs.findIndex(j => j.id === body.id);
    const job = { ...body, enabled: body.enabled !== false, updatedAt: Date.now() };
    if (idx >= 0) jobs[idx] = job; else jobs.push(job);
    saveCronJobs(jobs);
    startCronScheduler();
    return jsonReply(res, 200, { ok: true, job });
  }

  // ─── Cron: delete ───
  if (path.startsWith('/cron/') && req.method === 'DELETE') {
    const id = path.slice(6);
    const jobs = loadCronJobs().filter(j => j.id !== id);
    saveCronJobs(jobs);
    startCronScheduler();
    return jsonReply(res, 200, { ok: true });
  }

  // ─── Cron: execute now ───
  if (path.startsWith('/cron/') && path.endsWith('/run') && req.method === 'POST') {
    const id = path.slice(6, -4);
    const job = loadCronJobs().find(j => j.id === id);
    if (!job) return jsonReply(res, 404, { error: 'job not found' });
    await executeCronJob(job);
    return jsonReply(res, 200, { ok: true });
  }

  jsonReply(res, 404, { error: 'not found' });
});

// ─── Boot ───
server.listen(HUB_PORT, '0.0.0.0', () => {
  console.log(`[hub] morph-hub running on port ${HUB_PORT}`);
  console.log(`[hub] Relay: ${RELAY_URL || '(not configured)'}`);
  console.log(`[hub] VAPID: ${VAPID_PUBLIC ? 'configured' : 'not configured'}`);
});

// Start heartbeat (every 5 min)
setInterval(heartbeatCheck, 5 * 60 * 1000);
setTimeout(heartbeatCheck, 5000); // first check after 5s

// Start cron scheduler
startCronScheduler();

// Graceful shutdown
process.on('SIGTERM', () => { console.log('[hub] SIGTERM'); process.exit(0); });
process.on('SIGINT', () => { console.log('[hub] SIGINT'); process.exit(0); });
