// Diagnostic client-event sink (2026-05-29).
//
// POSTs UI + SW-lifecycle events to the relay (`POST /v2/clientlog`) so we can
// tail a real device's actual behavior while debugging two bugs:
//   A) the "New version available" Refresh toast does nothing / won't dismiss;
//   B) approval inputs (Drafts reject reason, Asks reply) "can't be finished
//      typing" / the list jumps.
//
// `keepalive: true` so events fired right before the Refresh-flow reload still
// flush. `BUILD_TAG` stamps every event with which bundle the device is running
// — the central test of the master hypothesis: "is the new build even reaching
// the device, or is the user pinned to a stale SW?". Bump BUILD_TAG every deploy.
export const BUILD_TAG = 'selfwake-12h-ceiling-v13';

export function clientLog(ev: string, data?: Record<string, unknown>): void {
  try {
    const body = JSON.stringify({ ev, build: BUILD_TAG, ctx: 'page', t: Date.now(), ...(data || {}) });
    // Note: window.fetch is monkey-patched in main.tsx but only acts on /v1/*
    // URLs, so /v2/clientlog passes straight through (no recursion).
    fetch('/v2/clientlog', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: true,
    }).catch(() => { /* network down — drop silently */ });
  } catch { /* logging must never throw */ }
}

// Exposed for manual probing from the device console.
try { (window as any).__clientLog = clientLog; } catch { /* SSR/no-window */ }
