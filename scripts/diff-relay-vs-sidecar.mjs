#!/usr/bin/env node
/**
 * diff-relay-vs-sidecar.mjs — compare relay's per-tty session assignment
 * (what Morph actually broadcasts to the phone) against sidecar truth
 * (what claude is actually running). Any mismatch row is a wrong display.
 *
 * Read-only. Hits relay's /v2/claude/pane-debug + local sidecar files.
 */
import { execSync, spawnSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const RELAY = process.env.MORPH_RELAY_URL || 'http://localhost:3001';
const TOKEN = process.env.MORPH_TOKEN || 'test-token';
const SESSIONS_DIR = join(homedir(), '.claude', 'sessions');

function ps(args) {
  return spawnSync('ps', args, { encoding: 'utf-8', timeout: 2000 }).stdout || '';
}
function findWrapper(tty) {
  for (const line of ps(['-t', tty, '-o', 'pid=,command=']).split('\n')) {
    if (!line.includes('morph-claude.mjs')) continue;
    const m = line.trim().match(/^(\d+)/);
    if (m) return Number(m[1]);
  }
  return null;
}
function findClaudeChild(wrapperPid) {
  if (!wrapperPid) return null;
  for (const line of ps(['-eo', 'pid=,ppid=,comm=']).split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!m) continue;
    const [, pid, ppid, comm] = m;
    if (Number(ppid) !== wrapperPid) continue;
    if (comm.trim() === 'claude') return Number(pid);
    if (existsSync(join(SESSIONS_DIR, `${pid}.json`))) return Number(pid);
  }
  return null;
}
function sidecarTruth(tty) {
  const w = findWrapper(tty);
  if (!w) return { source: 'no wrapper' };
  const c = findClaudeChild(w);
  if (!c) return { source: 'no claude child', wrapper: w };
  const f = join(SESSIONS_DIR, `${c}.json`);
  if (!existsSync(f)) return { source: 'no sidecar', wrapper: w, claude: c };
  try {
    const d = JSON.parse(readFileSync(f, 'utf-8'));
    return { sessionId: d.sessionId, wrapper: w, claude: c, source: 'sidecar' };
  } catch (e) {
    return { source: `sidecar parse failed: ${e.message}`, wrapper: w, claude: c };
  }
}

async function getRelayView() {
  const r = await fetch(`${RELAY}/v2/claude/pane-debug`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  if (!r.ok) throw new Error(`relay HTTP ${r.status}`);
  return r.json();
}

const relay = await getRelayView();
const rows = [];
for (const p of (relay.panes || [])) {
  const tty = p.tty;
  const truth = sidecarTruth(tty);
  const truthSid = truth.sessionId || null;
  const relaySid = p.sessionId || null;
  const match = truthSid && relaySid && truthSid === relaySid;
  rows.push({
    tty,
    truth: truthSid,
    relay: relaySid,
    match,
    relayMatchedFile: p.matchedJsonlFile || null,
    relayPreload: p.hasPreload,
    preloadLastMsg: p.preloadPreview?.lastMsg || null,
    truthSource: truth.source,
  });
}

console.log(`relay @ ${RELAY}    pane-debug @ ${new Date(relay.ts).toISOString()}    panes=${relay.paneCount}`);
console.log('');
console.log('tty       match  truth (sidecar)    relay (broadcast)  preload  last-msg-shown');
console.log('--------  -----  -----------------  -----------------  -------  ---------------------------');
for (const r of rows) {
  const flag = r.match ? '✓' : r.relay ? '❌' : '·';
  const t = (r.truth || '(none)').slice(0, 17);
  const rl = (r.relay || '(none)').slice(0, 17);
  const pre = r.relayPreload ? 'yes' : 'no';
  const last = (r.preloadLastMsg || '').slice(0, 40).replace(/\n/g, ' ');
  console.log(`${r.tty.padEnd(9)} ${flag.padEnd(5)}  ${t.padEnd(17)}  ${rl.padEnd(17)}  ${pre.padEnd(7)}  ${last}`);
}

const mismatches = rows.filter(r => r.relay && r.truth && !r.match);
const missing = rows.filter(r => !r.relay && r.truth);
console.log('');
console.log(`Mismatches (relay broadcasts WRONG sessionId): ${mismatches.length}`);
for (const r of mismatches) {
  console.log(`  ${r.tty}: relay says ${r.relay?.slice(0,8)} → "${(r.preloadLastMsg || '').slice(0, 60)}"`);
  console.log(`     truth: ${r.truth?.slice(0,8)} (claude pid present, sidecar valid)`);
}
console.log('');
console.log(`Missing (relay has no sessionId, fell to Terminus): ${missing.length}`);
for (const r of missing) console.log(`  ${r.tty}: truth ${r.truth?.slice(0,8)} — relay didn't get it`);

process.exit(mismatches.length > 0 ? 1 : 0);
