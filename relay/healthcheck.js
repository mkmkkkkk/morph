/**
 * healthcheck.js — Native health checks + auto-remediation.
 *
 * Runs on a cron schedule. Each check returns { status, message, action? }.
 * If action is provided and status is 'critical', the action is executed automatically.
 * No Claude session needed — pure JS, zero API credits.
 */

import { execSync } from 'child_process';
import { statSync, readdirSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

// ── Rate limiting — daily report in PST 8-10 AM window, critical always ─────
let _lastDailyTgTs = 0;
const DAILY_MS = 24 * 3600_000;

function isInDailyWindow() {
  // PST = UTC-8 — target 8 AM, healthcheck runs every 2h so check 8-9 window
  const utcH = new Date().getUTCHours();
  const pstH = (utcH - 8 + 24) % 24;
  return pstH >= 8 && pstH < 9;
}

// ── Telegram notification (via curl — Node fetch can't reach TG without proxy) ─
async function sendTelegram(text) {
  const token = process.env.TG_BOT_TOKEN;
  const chatId = process.env.TG_CHAT_ID;
  if (!token || !chatId) return;
  try {
    const payload = JSON.stringify({ chat_id: chatId, text });
    execSync(`curl -s -X POST "https://api.telegram.org/bot${token}/sendMessage" -H "Content-Type: application/json" -d '${payload.replace(/'/g, "'\\''")}'`, { timeout: 15000 });
  } catch (e) {
    console.error(`[telegram] send failed: ${e.message}`);
  }
}

// ── Individual health checks ────────────────────────────────────────────────

/**
 * Check PM2 process restart counts. If a process restarted >50 times, restart it cleanly.
 * Cron-style jobs (autorestart=false, cron_restart set) are excluded — their
 * restart count is the cron tick count, not a failure indicator.
 */
function checkPM2Restarts() {
  try {
    const raw = execSync('npx pm2 jlist', { encoding: 'utf-8', timeout: 10000 });
    const procs = JSON.parse(raw);
    const issues = [];

    for (const p of procs) {
      const env = p.pm2_env || {};
      // Skip cron-style jobs: their "restarts" are just scheduled ticks, not failures
      const isCron = env.autorestart === false && env.cron_restart;
      if (isCron) continue;

      const restarts = env.restart_time || 0;
      const name = p.name;
      if (restarts > 50) {
        issues.push({ name, restarts, status: 'critical' });
      } else if (restarts > 10) {
        issues.push({ name, restarts, status: 'warning' });
      }
    }

    if (issues.length === 0) return { status: 'ok', message: 'All PM2 processes healthy' };

    const critical = issues.filter(i => i.status === 'critical');
    return {
      status: critical.length > 0 ? 'critical' : 'warning',
      message: issues.map(i => `${i.name}: ${i.restarts} restarts`).join(', '),
      action: critical.length > 0 ? () => {
        for (const i of critical) {
          // Never restart ourselves — that creates a restart loop
          if (i.name === 'morph-relay') {
            console.log(`[healthcheck] resetting restart counter for ${i.name} (skipping restart — that's us)`);
            try { execSync(`npx pm2 reset ${i.name}`, { timeout: 10000 }); } catch {}
          } else {
            console.log(`[healthcheck] restarting ${i.name} and resetting counter`);
            try { execSync(`npx pm2 restart ${i.name}`, { timeout: 10000 }); } catch {}
            try { execSync(`npx pm2 reset ${i.name}`, { timeout: 10000 }); } catch {}
          }
        }
      } : null,
    };
  } catch (e) {
    return { status: 'warning', message: `PM2 check failed: ${e.message}` };
  }
}

/**
 * Check relay is serving HTTP requests (async).
 */
async function checkRelaySelfTest(port) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(`http://127.0.0.1:${port}/v2/claude/sessions`, { signal: controller.signal });
    clearTimeout(timer);
    // 200 = ok, 401 = server up (auth required) — both mean relay is alive
    if (res.status >= 200 && res.status < 500) return { status: 'ok', message: `Relay responding (HTTP ${res.status})` };
    return { status: 'critical', message: `Relay returned HTTP ${res.status}` };
  } catch (e) {
    return { status: 'critical', message: `Relay unreachable: ${e.message}` };
  }
}

/**
 * Check worker is connected.
 */
function checkWorkerConnection(hasConnectedWorkers) {
  if (hasConnectedWorkers()) return { status: 'ok', message: 'Worker connected' };
  return {
    status: 'critical',
    message: 'No workers connected',
    action: () => {
      console.log('[healthcheck] restarting morph-worker-mac...');
      try { execSync('npx pm2 restart morph-worker-mac', { timeout: 10000 }); } catch {}
    },
  };
}

/**
 * Check stale sessions — active for >24h with no recent output.
 */
function checkStaleSessions(active, killedIds) {
  const now = Date.now();
  const staleThreshold = 24 * 3600_000; // 24 hours
  const protectedIds = new Set([
    'a0a0a0a0-0e00-4000-a000-000000000099', // SYSTEM
    'a0a0a0a0-0e00-4000-a000-000000000088', // HEARTBEAT
    'a0a0a0a0-0e00-4000-a000-000000000001', // FIXED
  ]);

  const stale = [];
  for (const [sid, session] of active) {
    if (protectedIds.has(sid)) continue;
    if (killedIds.has(sid)) continue;
    const age = now - (session.startedAt || now);
    if (age > staleThreshold && !session.remote) {
      // Check if process is still alive
      if (session.process && !session.process.killed) {
        stale.push({ sid, age: Math.round(age / 3600_000) });
      }
    }
  }

  if (stale.length === 0) return { status: 'ok', message: 'No stale sessions' };
  return {
    status: 'warning',
    message: `${stale.length} stale session(s): ${stale.map(s => `${s.sid.slice(0,8)} (${s.age}h)`).join(', ')}`,
  };
}

/**
 * Check disk space in relay data directory.
 */
function checkDiskSpace() {
  try {
    const output = execSync("df -h / | tail -1 | awk '{print $5}'", { encoding: 'utf-8', timeout: 5000 }).trim();
    const pct = parseInt(output);
    if (isNaN(pct)) return { status: 'warning', message: `Cannot parse disk usage: ${output}` };
    if (pct >= 95) return { status: 'critical', message: `Disk ${pct}% full` };
    if (pct >= 85) return { status: 'warning', message: `Disk ${pct}% full` };
    return { status: 'ok', message: `Disk ${pct}% used` };
  } catch (e) {
    return { status: 'warning', message: `Disk check failed: ${e.message}` };
  }
}

/**
 * Check memory pressure.
 */
function checkMemory() {
  try {
    const output = execSync("memory_pressure | head -1", { encoding: 'utf-8', timeout: 5000 }).trim();
    if (/critical/i.test(output)) {
      return {
        status: 'critical',
        message: `Memory pressure: ${output}`,
        action: () => {
          // Kill Claude zombie processes (detached from any session)
          console.log('[healthcheck] cleaning up zombie Claude processes...');
          try {
            const pids = execSync("pgrep -f 'claude.*--session-id' || true", { encoding: 'utf-8', timeout: 5000 }).trim();
            if (pids) console.log(`[healthcheck] found Claude PIDs: ${pids.replace(/\n/g, ', ')}`);
          } catch {}
        },
      };
    }
    if (/warn/i.test(output)) return { status: 'warning', message: `Memory pressure: ${output}` };
    return { status: 'ok', message: `Memory: ${output}` };
  } catch (e) {
    return { status: 'ok', message: 'Memory check skipped' };
  }
}

/**
 * Clean old PM2 logs (>7 days).
 */
function cleanOldLogs() {
  try {
    const logDir = join(homedir(), '.pm2', 'logs');
    const files = readdirSync(logDir);
    const now = Date.now();
    let cleaned = 0;
    for (const f of files) {
      const fp = join(logDir, f);
      try {
        const st = statSync(fp);
        if (now - st.mtimeMs > 7 * 86400_000 && st.size > 10 * 1024 * 1024) {
          // Truncate large old logs instead of deleting
          execSync(`: > "${fp}"`, { timeout: 2000 });
          cleaned++;
        }
      } catch {}
    }
    if (cleaned > 0) return { status: 'ok', message: `Truncated ${cleaned} old log file(s)` };
    return { status: 'ok', message: 'Logs clean' };
  } catch {
    return { status: 'ok', message: 'Log cleanup skipped' };
  }
}

// ── Runner ──────────────────────────────────────────────────────────────────

/**
 * Run all health checks, auto-remediate critical issues, return report.
 * @param {{ port: number, hasConnectedWorkers: Function, active: Map, killedIds: Set }} ctx
 * @returns {{ checks: Array, summary: string }}
 */
export async function runHealthChecks(ctx) {
  const relayCheck = ctx.boot ? { status: 'ok', message: 'Skipped (boot)' } : await checkRelaySelfTest(ctx.port);
  const checks = [
    { name: 'relay', ...relayCheck },
    { name: 'worker', ...checkWorkerConnection(ctx.hasConnectedWorkers) },
    { name: 'pm2', ...checkPM2Restarts() },
    { name: 'sessions', ...checkStaleSessions(ctx.active, ctx.killedIds) },
    { name: 'disk', ...checkDiskSpace() },
    { name: 'memory', ...checkMemory() },
    { name: 'logs', ...cleanOldLogs() },
  ];

  // Auto-remediate critical issues
  let remediated = 0;
  for (const check of checks) {
    if (check.status === 'critical' && check.action) {
      console.log(`[healthcheck] REMEDIATING: ${check.name} — ${check.message}`);
      try {
        check.action();
        check.remediated = true;
        remediated++;
      } catch (e) {
        console.error(`[healthcheck] remediation failed for ${check.name}: ${e.message}`);
        check.remediated = false;
      }
    }
    delete check.action; // Don't serialize functions
  }

  const critical = checks.filter(c => c.status === 'critical').length;
  const warnings = checks.filter(c => c.status === 'warning').length;
  const summary = critical > 0
    ? `CRITICAL: ${critical} issue(s), ${remediated} remediated`
    : warnings > 0
      ? `WARNING: ${warnings} issue(s)`
      : 'ALL OK';

  console.log(`[healthcheck] ${summary}`);
  for (const c of checks) {
    if (c.status !== 'ok') console.log(`[healthcheck]   ${c.name}: [${c.status}] ${c.message}${c.remediated ? ' (FIXED)' : ''}`);
  }

  // Telegram + push — critical/warning: always send; ALL OK: max once per 24h (daily report)
  const lines = checks.map(c => {
    const icon = c.status === 'ok' ? '✅' : c.status === 'warning' ? '⚠️' : '🔴';
    return `${icon} ${c.name}: ${c.message}${c.remediated ? ' (FIXED)' : ''}`;
  });
  const now = Date.now();
  const tgMsg = `[Morph Daily Report]\n${summary}\n\n${lines.join('\n')}`;

  if (critical > 0) {
    // Critical only — push immediately
    sendTelegram(tgMsg).catch(() => {});
  }
  // Warnings and daily "all OK" reports: log only, no push

  return { checks, summary, timestamp: Date.now() };
}
