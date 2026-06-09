/**
 * Health diagnostic — 2026-05-27.
 *
 * Tracks 3 failure-mode signals so the OfflineBanner can show a SPECIFIC reason
 * instead of generic "Mac is offline":
 *   (a) SW failed to register → bundle/index unreachable on cold load
 *   (b) WS to relay disconnected → realtime channel down
 *   (c) /v1/* fetch 4xx/5xx → REST API failing (relay alive but errors)
 *
 * Signals are written from main.tsx (SW reg + fetch monkey-patch) and
 * connection.ts onState() callback (wired in App.tsx mount effect).
 * Banner reads via diagnose().
 */

export type FailureKind = 'sw-fail' | 'ws-disconnect' | 'api-fail';

let lastWsOkTs = Date.now();
let lastApiOkTs = 0;
let wsConnected = false;
let swFailed = false;
let lastApiFail: { url: string; status: number | null; ts: number } | null = null;

const listeners = new Set<() => void>();
function fire() {
  for (const fn of listeners) {
    try { fn(); } catch {}
  }
}

export function onHealthChange(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function noteSWFail() {
  if (!swFailed) {
    swFailed = true;
    fire();
  }
}

export function noteWS(state: string) {
  const wasConnected = wsConnected;
  wsConnected = state === 'connected';
  if (wsConnected) {
    lastWsOkTs = Date.now();
    if (!wasConnected) fire();
  } else if (wasConnected) {
    fire();
  }
}

export function noteApiOk(url: string) {
  if (!url.includes('/v1/')) return;
  lastApiOkTs = Date.now();
  if (lastApiFail) {
    lastApiFail = null;
    fire();
  }
}

export function noteApiFail(url: string, status: number | null) {
  if (!url.includes('/v1/')) return;
  lastApiFail = { url, status, ts: Date.now() };
  fire();
}

export type Diagnosis = {
  kind: FailureKind;
  text: string;       // banner main text (Chinese, terse)
  lastOkSec: number;  // seconds since last known-good
} | null;

export function diagnose(): Diagnosis {
  const now = Date.now();
  // Priority: WS > API > SW.
  // WS is the primary realtime channel — if it's down, everything else is downstream.
  if (!wsConnected) {
    const sec = Math.floor((now - lastWsOkTs) / 1000);
    return {
      kind: 'ws-disconnect',
      text: `❌ relay 没回应 (上次成功 ${sec}s 前) — 检查 Clash Verge / 网络`,
      lastOkSec: sec,
    };
  }
  // /v1/* fetch failed within last 30s and no successful call since
  if (lastApiFail && now - lastApiFail.ts < 30_000 && lastApiFail.ts > lastApiOkTs) {
    const sec = Math.floor((now - (lastApiOkTs || lastApiFail.ts)) / 1000);
    const statusTxt = lastApiFail.status == null ? 'no response' : String(lastApiFail.status);
    // Shorten URL for display
    const short = lastApiFail.url.replace(/^https?:\/\/[^/]+/, '').slice(0, 30);
    return {
      kind: 'api-fail',
      text: `❌ ${short} ${statusTxt} — relay 在但 API 报错`,
      lastOkSec: sec,
    };
  }
  if (swFailed) {
    return {
      kind: 'sw-fail',
      text: `⚠️ Service Worker 注册失败 — 离线缓存不可用, 刷新可能慢`,
      lastOkSec: 0,
    };
  }
  return null;
}

// Test hook: expose internals on window so e2e can inspect / reset.
if (typeof window !== 'undefined') {
  (window as any).__morphHealth = {
    diagnose,
    state: () => ({ lastWsOkTs, lastApiOkTs, wsConnected, swFailed, lastApiFail }),
    reset: () => {
      lastWsOkTs = Date.now();
      lastApiOkTs = 0;
      wsConnected = false;
      swFailed = false;
      lastApiFail = null;
      fire();
    },
  };
}
