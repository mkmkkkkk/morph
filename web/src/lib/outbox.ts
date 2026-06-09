/**
 * Durable message outbox (2026-05-28).
 *
 * Problem the user reported: 发出去石沉大海 — WS blip drops a message between
 * client and relay, the message vanishes silently. No retry, no surfacing.
 *
 * Design:
 * - Every TTY send is enqueued here FIRST with a client_uuid + persisted to
 *   localStorage so tab close / refresh doesn't lose pending sends.
 * - sendToTTY emits with that uuid; relay echoes a `direct-send-ack` event
 *   carrying the same uuid → we mark acked + drop from outbox.
 * - If no ACK lands by the backoff schedule, the send is retried. Backoff:
 *   5s, 15s, 30s, 60s, 60s — total ~170s of active retries. After 5 minutes
 *   from createdAt the entry is hard-failed (status='failed') and stays in
 *   outbox until the user explicitly clears or retries it.
 * - Optimistic UI: callers display the message immediately with
 *   `status:'pending'`. On ack → 'acked' (or remove). On fail → 'failed'
 *   with a retry button.
 *
 * Storage: localStorage (one key, JSON array). IndexedDB would be overkill;
 * outbox depth is ≤ N pending msgs and the JSON is < 1KB typical.
 */

import { sendToTTY, getState, onState } from './connection';

const STORAGE_KEY = 'morph-outbox-v1';
const MAX_AGE_MS = 5 * 60_000;       // 5 minutes → hard-fail
const TICK_MS = 5_000;
const RETRY_DELAYS = [5_000, 15_000, 30_000, 60_000, 60_000]; // attempt N waits this long

export type OutboxStatus = 'pending' | 'acked' | 'failed';

export interface OutboxEntry {
  uuid: string;
  tty: string;
  message: string;            // EXACT bytes to send (incl trailing '\r')
  createdAt: number;
  attempts: number;           // number of send attempts (1 after first emit)
  lastAttemptAt: number;
  status: OutboxStatus;
  lastError?: string;
  ackedAt?: number;
}

type Listener = () => void;

function genUuid(): string {
  // Web Crypto if present; fall back to randomness + ts.
  const g: any = globalThis;
  if (g.crypto?.randomUUID) return g.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

class Outbox {
  private items: OutboxEntry[] = [];
  private listeners = new Set<Listener>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private wsUnsub: (() => void) | null = null;

  constructor() {
    this.load();
    this.startTicker();
    this.wireWsRetry();
  }

  /** Enqueue a new send and emit it immediately. Returns the entry. */
  enqueue(tty: string, message: string): OutboxEntry {
    const entry: OutboxEntry = {
      uuid: genUuid(),
      tty,
      message,
      createdAt: Date.now(),
      attempts: 0,
      lastAttemptAt: 0,
      status: 'pending',
    };
    this.items.push(entry);
    this.persist();
    this.fire();
    // Attempt 1 now (regardless of WS state — sendToTTY no-ops if not connected,
    // and the retry tick will pick it up later).
    this.attempt(entry);
    return entry;
  }

  /** Mark an entry acked by uuid. Called by socket 'direct-send-ack' handler. */
  markAcked(uuid: string): boolean {
    const i = this.items.findIndex((x) => x.uuid === uuid);
    if (i < 0) return false;
    this.items[i].status = 'acked';
    this.items[i].ackedAt = Date.now();
    // Garbage collect acked entries after a short delay so the UI can show the ✓ flip.
    setTimeout(() => {
      this.items = this.items.filter((x) => x.uuid !== uuid);
      this.persist();
      this.fire();
    }, 400);
    this.persist();
    this.fire();
    return true;
  }

  /** Force a retry on a specific entry (user tapped the retry button). */
  retry(uuid: string): void {
    const e = this.items.find((x) => x.uuid === uuid);
    if (!e) return;
    e.status = 'pending';
    e.lastError = undefined;
    this.persist();
    this.fire();
    this.attempt(e);
  }

  /** Remove a single entry (cancel / dismiss). */
  remove(uuid: string): void {
    this.items = this.items.filter((x) => x.uuid !== uuid);
    this.persist();
    this.fire();
  }

  /** All entries (pending + failed; acked are GC'd quickly). */
  getAll(): OutboxEntry[] {
    return [...this.items];
  }

  pending(): OutboxEntry[] {
    return this.items.filter((x) => x.status === 'pending');
  }

  failed(): OutboxEntry[] {
    return this.items.filter((x) => x.status === 'failed');
  }

  onChange(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  /** Hard reset — test hook. */
  _resetForTests(): void {
    this.items = [];
    this.persist();
    this.fire();
  }

  // ── internals ────────────────────────────────────────────────────────────

  private attempt(e: OutboxEntry): void {
    e.attempts += 1;
    e.lastAttemptAt = Date.now();
    this.persist();
    try {
      // 2026-05-28 submit mode: single frame on the wire, but the relay
      // expands it server-side into nerve dispatch.send_text's proven
      // 3-step protocol (paste → 400ms sleep → raw '\r'). That's the only
      // shape Claude Code TUI reliably treats as a Submit — `\r` bytes
      // embedded in a bracketed paste are literal, not Enter. Frontend
      // never had to know about the splitting; relay owns the timing.
      sendToTTY(e.tty, e.message, e.uuid, { submit: true });
    } catch (err: any) {
      e.lastError = String(err?.message || err);
      this.persist();
    }
    this.fire();
  }

  private tick = (): void => {
    if (this.items.length === 0) return;
    const now = Date.now();
    let dirty = false;
    for (const e of this.items) {
      if (e.status !== 'pending') continue;
      // Hard-fail past 5 minutes
      if (now - e.createdAt > MAX_AGE_MS) {
        e.status = 'failed';
        if (!e.lastError) e.lastError = 'timed out (no ack in 5min)';
        dirty = true;
        continue;
      }
      // Backoff: attempts=1 means just sent the first try — wait RETRY_DELAYS[0] before retry.
      const delayIdx = Math.min(e.attempts - 1, RETRY_DELAYS.length - 1);
      const due = e.lastAttemptAt + RETRY_DELAYS[Math.max(0, delayIdx)];
      if (now >= due) {
        this.attempt(e);
        dirty = true;
      }
    }
    if (dirty) { this.persist(); this.fire(); }
  };

  private startTicker(): void {
    if (this.timer) return;
    this.timer = setInterval(this.tick, TICK_MS);
  }

  private wireWsRetry(): void {
    if (this.wsUnsub) return;
    let prev = getState();
    this.wsUnsub = onState((s) => {
      // Transition into 'connected' → kick the ticker once immediately.
      if (prev !== 'connected' && s === 'connected') {
        // Reset lastAttemptAt for pending items so they retry now (not after backoff window).
        for (const e of this.items) {
          if (e.status === 'pending') e.lastAttemptAt = 0;
        }
        this.tick();
      }
      prev = s;
    });
  }

  private load(): void {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        this.items = arr.filter((x: any) => x && x.uuid && x.tty && typeof x.message === 'string');
      }
    } catch {}
  }

  private persist(): void {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.items));
    } catch {}
  }

  private fire(): void {
    for (const l of this.listeners) {
      try { l(); } catch {}
    }
  }
}

export const outbox = new Outbox();

// Test hook — exposed on window for Playwright.
if (typeof window !== 'undefined') {
  (window as any).__morphOutbox = outbox;
}
