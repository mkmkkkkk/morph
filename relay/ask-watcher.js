/**
 * ask-watcher.js -- Web Push triggers for Nerve user-asks and content drafts.
 *
 * The relay is the always-on host for Web Push (it owns the VAPID keys and the
 * subscription store in push.js). The events the user actually cares about --
 * "a new ask needs my answer" and "a draft is waiting for my approval" -- are
 * produced by the Python Nerve layer, which writes them to JSON state files and
 * (previously) only notified via Telegram. Telegram delivery fails on the user's
 * network (LibreSSL EOF through the mihomo proxy), so those notifications never
 * reached the device.
 *
 * This module watches the two state files server-side and fires a Web Push the
 * moment a new ask appears or a draft enters `pending_review`. Watching the file
 * (rather than having Python POST to the relay) is deliberate: it catches every
 * writer (nerve CLI, worker sessions, the web ask form) in one place and avoids
 * the localhost-through-proxy 403 + auth coupling a cross-process HTTP call hits.
 *
 * Data files:
 *   <NERVE_STATE_DIR>/user_asks.json     -- { asks: [{ id, title, status, ... }] }
 *   <NERVE_STATE_DIR>/content_queue.json -- { items: [{ id, title, channel, status, ... }] }
 *   relay/data/notified-ids.json         -- persisted dedup baseline (auto-created)
 *
 * Touches NO session-resolution / layout code. Purely additive.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, watch } from 'fs';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { sendPush } from './push.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, 'data');

// Nerve state lives in the sibling `nerve/` project. Override with NERVE_STATE_DIR.
const NERVE_STATE_DIR =
  process.env.NERVE_STATE_DIR || resolve(__dirname, '../../nerve/state');
const ASKS_PATH = join(NERVE_STATE_DIR, 'user_asks.json');
const QUEUE_PATH = join(NERVE_STATE_DIR, 'content_queue.json');
const SEEN_PATH = join(DATA_DIR, 'notified-ids.json');

// On a restart-after-downtime, cap how many missed items we replay so a long
// backlog can't flood the device. The cap is logged, never silent.
const CATCHUP_CAP = 5;

// Debounce file-change bursts (editors/atomic writes fire multiple events).
const DEBOUNCE_MS = 400;

/** @returns {{asks: string[], drafts: string[]}} persisted dedup sets. */
function loadSeen() {
  try {
    const raw = JSON.parse(readFileSync(SEEN_PATH, 'utf-8'));
    return {
      asks: Array.isArray(raw.asks) ? raw.asks : [],
      drafts: Array.isArray(raw.drafts) ? raw.drafts : [],
    };
  } catch {
    return null; // null = file absent/corrupt → first-run baseline
  }
}

/**
 * Persist the dedup sets, capped to the most recent 500 ids per category so the
 * file cannot grow unbounded.
 * @param {{asks: Set<string>, drafts: Set<string>}} seen
 */
function saveSeen(seen) {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(
    SEEN_PATH,
    JSON.stringify(
      {
        asks: [...seen.asks].slice(-500),
        drafts: [...seen.drafts].slice(-500),
      },
      null,
      2
    )
  );
}

/**
 * Read a JSON file, returning a fallback on any error (missing/corrupt/partial
 * write). Never throws -- a transient read failure must not crash the watcher.
 * @param {string} path
 * @param {*} fallback
 */
function readJsonSafe(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return fallback;
  }
}

/** @returns {Array<{id, title, detail, tag, status}>} pending asks in the file. */
function readPendingAsks() {
  const data = readJsonSafe(ASKS_PATH, { asks: [] });
  const asks = Array.isArray(data.asks) ? data.asks : [];
  return asks.filter((a) => a && a.id && a.status === 'pending');
}

/** @returns {Array<{id, title, channel, status}>} drafts awaiting review. */
function readPendingDrafts() {
  const data = readJsonSafe(QUEUE_PATH, { items: [] });
  const items = Array.isArray(data.items) ? data.items : [];
  return items.filter((i) => i && i.id && i.status === 'pending_review');
}

/**
 * Push a notification for a newly-created ask.
 * @param {{id: string, title: string, detail?: string, tag?: string}} ask
 */
function pushAsk(ask) {
  const tag = ask.tag ? `[${ask.tag}] ` : '';
  const body = ask.detail
    ? ask.detail.length > 160
      ? ask.detail.slice(0, 160) + '…'
      : ask.detail
    : tag + ask.title;
  return sendPush('❗ Task required', `${tag}${ask.title}`.trim(), {
    type: 'ask',
    id: ask.id,
    tag: `ask-${ask.id}`,
    url: '/',
    bodyDetail: body,
  })
    .then((r) => console.log(`[ask-watcher] push ask ${ask.id} → sent=${r.sent} failed=${r.failed}`))
    .catch((e) => console.error(`[ask-watcher] push ask ${ask.id} failed:`, e?.message));
}

/**
 * Push a notification for a draft that entered pending_review.
 * @param {{id: string, title: string, channel?: string}} draft
 */
function pushDraft(draft) {
  const channel = draft.channel ? ` → ${draft.channel}` : '';
  return sendPush('📝 Draft to review', `${draft.title || draft.id}${channel}`, {
    type: 'draft',
    id: draft.id,
    tag: `draft-${draft.id}`,
    url: '/',
  })
    .then((r) => console.log(`[ask-watcher] push draft ${draft.id} → sent=${r.sent} failed=${r.failed}`))
    .catch((e) => console.error(`[ask-watcher] push draft ${draft.id} failed:`, e?.message));
}

/**
 * Start watching the Nerve state files and fire Web Push on new asks / drafts.
 *
 * First-ever run (no persisted dedup file) baselines the current backlog as
 * "already notified" so deploying the feature does not replay 87 historical
 * asks. Subsequent restarts replay up to CATCHUP_CAP items missed while the
 * relay was down, then resume live watching.
 *
 * @returns {void}
 */
export function startAskWatcher() {
  const persisted = loadSeen();
  const seen = {
    asks: new Set(persisted?.asks || []),
    drafts: new Set(persisted?.drafts || []),
  };
  const firstRun = persisted === null;

  if (!existsSync(ASKS_PATH) && !existsSync(QUEUE_PATH)) {
    console.warn(
      `[ask-watcher] neither ${ASKS_PATH} nor ${QUEUE_PATH} exists — ` +
        `set NERVE_STATE_DIR. Watcher idle.`
    );
    return;
  }

  // --- Baseline / catch-up on startup ---
  const currentAsks = readPendingAsks();
  const currentDrafts = readPendingDrafts();

  if (firstRun) {
    // Mark everything currently present as seen; do not push the backlog.
    currentAsks.forEach((a) => seen.asks.add(a.id));
    currentDrafts.forEach((d) => seen.drafts.add(d.id));
    saveSeen(seen);
    console.log(
      `[ask-watcher] first run — baselined ${currentAsks.length} ask(s) + ` +
        `${currentDrafts.length} draft(s) as seen (no backlog push)`
    );
  } else {
    const newAsks = currentAsks.filter((a) => !seen.asks.has(a.id));
    const newDrafts = currentDrafts.filter((d) => !seen.drafts.has(d.id));
    const askBatch = newAsks.slice(-CATCHUP_CAP);
    const draftBatch = newDrafts.slice(-CATCHUP_CAP);
    if (newAsks.length > CATCHUP_CAP)
      console.log(
        `[ask-watcher] catch-up: ${newAsks.length} missed asks, pushing newest ${CATCHUP_CAP} (dropping ${newAsks.length - CATCHUP_CAP})`
      );
    if (newDrafts.length > CATCHUP_CAP)
      console.log(
        `[ask-watcher] catch-up: ${newDrafts.length} missed drafts, pushing newest ${CATCHUP_CAP} (dropping ${newDrafts.length - CATCHUP_CAP})`
      );
    // Mark ALL missed as seen (even dropped ones) so they never replay later.
    newAsks.forEach((a) => seen.asks.add(a.id));
    newDrafts.forEach((d) => seen.drafts.add(d.id));
    if (askBatch.length || draftBatch.length) {
      saveSeen(seen);
      askBatch.forEach(pushAsk);
      draftBatch.forEach(pushDraft);
      console.log(
        `[ask-watcher] catch-up pushed ${askBatch.length} ask(s) + ${draftBatch.length} draft(s)`
      );
    }
  }

  // --- Live watch with debounce ---
  let timer = null;
  const onChange = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(scan, DEBOUNCE_MS);
  };

  function scan() {
    let changed = false;
    for (const ask of readPendingAsks()) {
      if (!seen.asks.has(ask.id)) {
        seen.asks.add(ask.id);
        changed = true;
        console.log(`[ask-watcher] new ask ${ask.id}: ${ask.title}`);
        pushAsk(ask);
      }
    }
    for (const draft of readPendingDrafts()) {
      if (!seen.drafts.has(draft.id)) {
        seen.drafts.add(draft.id);
        changed = true;
        console.log(`[ask-watcher] draft pending_review ${draft.id}: ${draft.title || ''}`);
        pushDraft(draft);
      }
    }
    if (changed) saveSeen(seen);
  }

  // fs.watch can drop or coalesce events; watch each file independently and
  // tolerate the file briefly disappearing during atomic rename writes.
  function watchFile(path, label) {
    try {
      watch(path, { persistent: false }, onChange);
      console.log(`[ask-watcher] watching ${label}: ${path}`);
    } catch (e) {
      console.warn(`[ask-watcher] cannot watch ${label} (${path}): ${e.message}`);
    }
    // Watch the directory too — atomic writes (rename) replace the inode and can
    // break a file-level watch; the dir watch re-detects on the next change.
  }
  watchFile(ASKS_PATH, 'asks');
  watchFile(QUEUE_PATH, 'content_queue');

  // Safety net: a directory watch survives atomic-rename inode swaps that a
  // file-level watch misses. Re-arms the file watch path indirectly via scan.
  try {
    watch(NERVE_STATE_DIR, { persistent: false }, (_event, filename) => {
      if (filename === 'user_asks.json' || filename === 'content_queue.json') onChange();
    });
  } catch (e) {
    console.warn(`[ask-watcher] cannot watch state dir: ${e.message}`);
  }

  console.log('[ask-watcher] started');
}
