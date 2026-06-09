import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import App from './App';
import { sendToTTY, onDirectSendAck } from './lib/connection';
import { noteSWFail, noteApiOk, noteApiFail } from './lib/health';
import { clientLog, BUILD_TAG } from './lib/clientlog';

// Diagnostic: stamp every boot with the build the device is actually running and
// which SW (if any) currently controls the page — the master "is the new build
// reaching the device?" probe.
clientLog('boot', {
  build: BUILD_TAG,
  href: location.href,
  controller: navigator.serviceWorker?.controller?.scriptURL || null,
  standalone: (navigator as any).standalone ?? matchMedia('(display-mode: standalone)').matches,
});

// 2026-05-26 enter-fix test hook: expose sendToTTY to window so e2e can drive
// the REAL socket.io emit code path (vs simulating frames in addInitScript).
// Harmless in prod (only useful when something on window calls it).
(window as any).__morphSendToTTY = sendToTTY;
(window as any).__morphOnDirectSendAck = onDirectSendAck;

// 2026-05-27 diagnostic-banner: monkey-patch fetch so health.ts knows when
// /v1/* endpoints succeed or fail. One install, zero call-site edits.
(() => {
  const orig = window.fetch.bind(window);
  window.fetch = async (...args) => {
    const url = typeof args[0] === 'string' ? args[0] : (args[0] as Request)?.url || '';
    try {
      const res = await orig(...args);
      if (url.includes('/v1/')) {
        if (res.ok) noteApiOk(url);
        else noteApiFail(url, res.status);
      }
      return res;
    } catch (e) {
      if (url.includes('/v1/')) noteApiFail(url, null);
      throw e;
    }
  };
})();

// Single shared QueryClient. The morph list tabs (Drafts/Asks) use this for
// stale-while-revalidate polling: structuralSharing (default ON) keeps the
// reference of any unchanged item stable across refetches → memoized cards do
// not re-render/reload, and a failed/empty refetch keeps the last good `data`
// instead of blanking the list. This is the mature replacement for the old
// hand-rolled poll+setState that flashed the whole page every 10s.
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Background poll owns freshness; a focus refetch on top is fine but the
      // data is never considered stale-on-arrival enough to show a spinner.
      staleTime: 8_000,
      gcTime: 5 * 60_000,
      // One quick retry smooths a single transient relay blip; the server also
      // serves last-good, so the UI never blanks regardless.
      retry: 1,
      retryDelay: 1_000,
      // We drive resume-refetch explicitly per-tab (visibility), and a focus
      // refetch would double-fire with the interval — keep it off by default.
      refetchOnWindowFocus: false,
    },
  },
});

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={queryClient}>
    <App />
  </QueryClientProvider>,
);

if ('serviceWorker' in navigator) {
  // Stale-while-revalidate delivery: the SW serves the cached shell instantly and
  // revalidates in the background; when it detects a new version it posts
  // `morph-update-available`, which App surfaces as a "refresh" toast (so we do
  // NOT silently reload mid-use). reg.update() proactively checks for a new SW
  // script each load so the toast can appear without waiting for the browser's
  // own 24h check.
  navigator.serviceWorker.register('/sw.js')
    .then((reg) => {
      clientLog('sw_register_ok', {
        hasWaiting: !!reg.waiting,
        hasInstalling: !!reg.installing,
        active: reg.active?.scriptURL || null,
      });
      reg.update().then(() => clientLog('sw_update_called', { hasWaiting: !!reg.waiting })).catch((e) => clientLog('sw_update_fail', { err: String(e) }));
    })
    .catch((e) => { clientLog('sw_register_fail', { err: String(e) }); noteSWFail(); });

  // Top-level lifecycle probes (page side).
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    clientLog('controllerchange_global', { controller: navigator.serviceWorker.controller?.scriptURL || null });
  });
  navigator.serviceWorker.addEventListener('message', (e: MessageEvent) => {
    if (e.data?.type) clientLog('sw_message', { type: e.data.type });
  });
}
