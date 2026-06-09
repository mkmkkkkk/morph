/**
 * relay-watchdog.js — L13 availability for the morph relay (single PM2 process on
 * a single Mac = single point of failure).
 *
 * PM2 already restarts morph-relay when the PROCESS EXITS. It does NOT catch a
 * relay that is alive-but-wedged (event loop stuck, port not accepting, hung on a
 * bad fd) — to the OS the process is up, so PM2 leaves it. It also restarts
 * SILENTLY: nothing tells the owner the public surface (localhost → command
 * execution) just went dark. This watchdog closes both gaps:
 *
 *   1. Liveness probe: GET http://127.0.0.1:$PORT/health every CHECK_INTERVAL_S,
 *      direct (no proxy), short timeout. Counts CONSECUTIVE failures.
 *   2. Auto-recovery: FAIL_THRESHOLD consecutive failures → `pm2 restart
 *      morph-relay` (revives a wedged process AND one that exhausted max_restarts).
 *   3. Down/up SIGNAL: a Telegram alert on the up→down transition ("relay DOWN,
 *      auto-restarted") and the down→up transition ("relay RECOVERED"), plus a
 *      marker file other tooling/nerve can read. Alerts fire on STATE CHANGE only,
 *      never every cycle — no spam.
 *
 * Runs as its own PM2 app (morph-relay-watchdog). It is deliberately tiny and
 * dependency-free so it is far less likely to wedge than what it guards; PM2's own
 * autorestart covers the watchdog process itself.
 */
import 'dotenv/config';
import http from 'node:http';
import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = parseInt(process.env.PORT) || 3001;
const CHECK_INTERVAL_S = parseInt(process.env.WATCHDOG_INTERVAL_S) || 30;
const FAIL_THRESHOLD = parseInt(process.env.WATCHDOG_FAIL_THRESHOLD) || 3; // ~90s down before restart
const PROBE_TIMEOUT_MS = 5000;
const TARGET = 'morph-relay';
const MARKER = resolve(__dirname, 'data', 'relay-watchdog.status');

let consecutiveFails = 0;
let lastState = 'up'; // assume up at boot; first real transition alerts
let restartsTriggered = 0;

function log(msg) {
  console.log(`[relay-watchdog ${new Date().toISOString()}] ${msg}`);
}

/** Probe /health directly on loopback (bypasses any HTTP_PROXY env). */
function probe() {
  return new Promise((resolveProbe) => {
    const req = http.get(
      { host: '127.0.0.1', port: PORT, path: '/health', timeout: PROBE_TIMEOUT_MS },
      (res) => {
        res.resume(); // drain
        resolveProbe(res.statusCode === 200);
      },
    );
    req.on('error', () => resolveProbe(false));
    req.on('timeout', () => { req.destroy(); resolveProbe(false); });
  });
}

/** Telegram alert via curl (Node fetch can't reach TG without the proxy). */
function sendTelegram(text) {
  const token = process.env.TG_BOT_TOKEN;
  const chatId = process.env.TG_CHAT_ID;
  if (!token || !chatId) { log(`(no TG creds — would send: ${text})`); return; }
  try {
    const payload = JSON.stringify({ chat_id: chatId, text });
    execSync(
      `curl -s -X POST "https://api.telegram.org/bot${token}/sendMessage" -H "Content-Type: application/json" -d '${payload.replace(/'/g, "'\\''")}'`,
      { timeout: 15000 },
    );
  } catch (e) {
    log(`telegram send failed: ${e.message}`);
  }
}

function writeMarker(state, detail) {
  try {
    writeFileSync(MARKER, JSON.stringify({ state, detail, at: new Date().toISOString(), restartsTriggered }) + '\n');
  } catch { /* marker is best-effort */ }
}

function restartRelay() {
  try {
    execSync(`npx pm2 restart ${TARGET}`, { timeout: 20000 });
    restartsTriggered++;
    log(`pm2 restart ${TARGET} issued (#${restartsTriggered})`);
    return true;
  } catch (e) {
    log(`pm2 restart FAILED: ${e.message}`);
    return false;
  }
}

async function tick() {
  const healthy = await probe();

  if (healthy) {
    if (lastState === 'down') {
      log(`${TARGET} RECOVERED`);
      sendTelegram(`✅ morph-relay RECOVERED — /health 200 again on :${PORT}.`);
      writeMarker('up', 'recovered');
    }
    consecutiveFails = 0;
    lastState = 'up';
    return;
  }

  // unhealthy
  consecutiveFails++;
  log(`/health probe failed (${consecutiveFails}/${FAIL_THRESHOLD})`);
  if (consecutiveFails >= FAIL_THRESHOLD) {
    const wasUp = lastState === 'up';
    const restarted = restartRelay();
    if (wasUp) {
      sendTelegram(
        `🛑 morph-relay DOWN — /health failed ${consecutiveFails}x on :${PORT}. ` +
        `Auto-restart ${restarted ? 'issued' : 'FAILED — manual check needed'}.`,
      );
    }
    lastState = 'down';
    writeMarker('down', `restart ${restarted ? 'issued' : 'failed'} after ${consecutiveFails} fails`);
    consecutiveFails = 0; // reset so we give the restart a full window before re-restarting
  }
}

log(`start: probing :${PORT}/health every ${CHECK_INTERVAL_S}s, restart after ${FAIL_THRESHOLD} consecutive fails`);
writeMarker('up', 'watchdog started');
setInterval(tick, CHECK_INTERVAL_S * 1000);
tick();
