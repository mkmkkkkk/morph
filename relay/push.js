/**
 * push.js -- Web Push Notifications module
 *
 * Generates VAPID keys on first run, stores push subscriptions,
 * and sends push notifications to all registered clients.
 *
 * Data files (auto-created):
 *   relay/data/vapid.json      -- VAPID keypair
 *   relay/data/push-subs.json  -- array of PushSubscription objects
 */

import webpush from 'web-push';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, 'data');
const VAPID_PATH = join(DATA_DIR, 'vapid.json');
const SUBS_PATH = join(DATA_DIR, 'push-subs.json');

// Contact email for VAPID -- required by push services
const VAPID_CONTACT = process.env.VAPID_CONTACT || 'mailto:admin@example.com';

// ---- VAPID keys ----

function ensureDataDir() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
}

function loadOrCreateVapidKeys() {
  ensureDataDir();
  try {
    const raw = readFileSync(VAPID_PATH, 'utf-8');
    const keys = JSON.parse(raw);
    if (keys.publicKey && keys.privateKey) return keys;
  } catch {
    // File missing or corrupt -- generate new keys
  }
  const keys = webpush.generateVAPIDKeys();
  const data = { publicKey: keys.publicKey, privateKey: keys.privateKey };
  writeFileSync(VAPID_PATH, JSON.stringify(data, null, 2));
  console.log('[push] Generated new VAPID keypair');
  return data;
}

const vapidKeys = loadOrCreateVapidKeys();
webpush.setVapidDetails(VAPID_CONTACT, vapidKeys.publicKey, vapidKeys.privateKey);

// ---- Subscriptions ----

export function loadSubscriptions() {
  try {
    return JSON.parse(readFileSync(SUBS_PATH, 'utf-8'));
  } catch {
    return [];
  }
}

function saveSubscriptions(subs) {
  ensureDataDir();
  writeFileSync(SUBS_PATH, JSON.stringify(subs, null, 2));
}

/**
 * Register a push subscription. Deduplicates by endpoint.
 * @param {PushSubscription} sub -- the subscription object from the browser
 */
export function registerSubscription(sub) {
  if (!sub || !sub.endpoint) throw new Error('Invalid subscription: endpoint required');
  const subs = loadSubscriptions();
  // Replace existing subscription with same endpoint (keys may rotate)
  const idx = subs.findIndex(s => s.endpoint === sub.endpoint);
  if (idx >= 0) {
    subs[idx] = sub;
  } else {
    subs.push(sub);
  }
  saveSubscriptions(subs);
  console.log(`[push] Registered subscription (total: ${subs.length})`);
  return { ok: true, total: subs.length };
}

/**
 * Remove a subscription by endpoint.
 * @param {string} endpoint
 */
export function removeSubscription(endpoint) {
  if (!endpoint) throw new Error('endpoint required');
  const subs = loadSubscriptions();
  const before = subs.length;
  const filtered = subs.filter(s => s.endpoint !== endpoint);
  saveSubscriptions(filtered);
  console.log(`[push] Removed subscription (${before} -> ${filtered.length})`);
  return { ok: true, removed: before - filtered.length };
}

/**
 * Send a push notification to ALL registered subscriptions.
 * Automatically removes subscriptions that return 404/410 (expired/unsubscribed).
 *
 * @param {string} title   -- notification title
 * @param {string} body    -- notification body text
 * @param {object} [data]  -- extra data passed to the service worker
 */
export async function sendPush(title, body, data = {}) {
  const subs = loadSubscriptions();
  if (subs.length === 0) return { sent: 0, failed: 0 };

  const payload = JSON.stringify({
    title: title || 'Morph',
    body: body || '',
    data,
    tag: data.tag || 'morph-default',
  });

  let sent = 0;
  let failed = 0;
  const expiredEndpoints = [];

  const results = await Promise.allSettled(
    subs.map(sub => webpush.sendNotification(sub, payload))
  );

  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.status === 'fulfilled') {
      sent++;
    } else {
      failed++;
      const statusCode = result.reason?.statusCode;
      // 404 or 410 = subscription expired or unsubscribed -- remove it
      if (statusCode === 404 || statusCode === 410) {
        expiredEndpoints.push(subs[i].endpoint);
      } else {
        console.error(`[push] Failed to send to sub ${i}: ${result.reason?.message || result.reason}`);
      }
    }
  }

  // Clean up expired subscriptions
  if (expiredEndpoints.length > 0) {
    const cleaned = subs.filter(s => !expiredEndpoints.includes(s.endpoint));
    saveSubscriptions(cleaned);
    console.log(`[push] Cleaned ${expiredEndpoints.length} expired subscription(s)`);
  }

  return { sent, failed };
}

/**
 * Get the public VAPID key (needed by the browser to subscribe).
 */
export function getVapidPublicKey() {
  return vapidKeys.publicKey;
}
