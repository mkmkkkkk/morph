import Fastify from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { join } from 'path';
import { authMiddleware, generateToken, verifyToken, newAccountId } from './auth.js';
import {
  createAuthRequest, getAuthRequest, approveAuthRequest,
  createOrGetSession, listSessions, getSession, addSessionMessage,
  upsertMachine, listMachines,
  setVendorToken, getVendorToken,
  setSessionMachine,
} from './store.js';

export async function buildServer(socketIO) {
  const app = Fastify({ logger: false });

  // NOTE: these registers are AWAITED on purpose. @fastify/rate-limit installs an
  // onRoute hook during plugin init to read each route's per-route config
  // (config.rateLimit). Routes defined before that hook exists silently lose their
  // per-route limit. buildServer defines all routes synchronously below, so the
  // plugin must finish initialising FIRST — hence await (and async buildServer).
  await app.register(cors, {
    origin: (process.env.CORS_ORIGINS || 'http://localhost:5173,http://localhost:3001').split(','),
    credentials: true,
  });
  // Rate limit keyed on the REAL client IP. Behind cloudflared every request's
  // socket peer is 127.0.0.1, so req.ip alone would (a) bucket all public users
  // into one counter AND (b) match a naive localhost allowList = effectively NO
  // limit for public traffic (the bug, 2026-06-01). Cloudflare sets
  // CF-Connecting-IP to the true client; key on it, and only exempt requests that
  // are genuinely local (no CF/forwarded header + loopback peer) — the Mac itself,
  // nerve, and the e2e tests hitting :3001 directly.
  const realClientIp = (req) =>
    req.headers['cf-connecting-ip'] ||
    (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.ip;
  const isLoopbackDirect = (req) =>
    !req.headers['cf-connecting-ip'] &&
    !req.headers['x-forwarded-for'] &&
    (req.ip === '127.0.0.1' || req.ip === '::1');

  await app.register(rateLimit, {
    max: 300,
    timeWindow: '1 minute',
    keyGenerator: realClientIp,
    allowList: isLoopbackDirect,
  });

  // Health check (no auth)
  app.get('/health', async () => ({ status: 'ok', uptime: process.uptime() }));

  // ─── Auth ───

  // Tight limit on the public auth endpoint (brute-force surface) — 10/min per
  // real client IP, well under the 300/min global. Localhost stays exempt (allowList).
  app.post('/v1/auth/request', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    const { publicKey, supportsV2 } = request.body || {};
    if (!publicKey) return reply.code(400).send({ error: 'publicKey required' });

    const existing = getAuthRequest(publicKey);
    if (existing && existing.state === 'authorized') {
      return { state: 'authorized', token: existing.token, response: existing.response };
    }

    if (!existing) {
      createAuthRequest(publicKey);
    }

    // SECURITY (2026-06-01): do NOT auto-approve + return the static token to an
    // unauthenticated caller. That turned this public endpoint into a credential
    // dispenser — anyone hitting localhost/v1/auth/request got STATIC_TOKEN
    // back and full command-exec via /v2/claude/send (RCE). The morph PWA never
    // uses this flow (the owner pastes the token into the password gate →
    // localStorage 'morph-auth'); approval happens only via the authenticated
    // /v1/auth/approve below. So requests stay 'pending' — no token over the wire.
    return { state: 'pending' };
  });

  // Approve auth request (called by daemon side)
  app.post('/v1/auth/approve', { preHandler: authMiddleware }, async (request, reply) => {
    const { publicKey, response } = request.body || {};
    if (!publicKey) return reply.code(400).send({ error: 'publicKey required' });

    const token = generateToken(newAccountId());
    approveAuthRequest(publicKey, token, response || null);
    return { ok: true };
  });

  // ─── Sessions ───

  app.post('/v1/sessions', { preHandler: authMiddleware }, async (request) => {
    const { tag, metadata, agentState, dataEncryptionKey } = request.body || {};
    const { session } = createOrGetSession(tag, metadata, agentState, dataEncryptionKey, request.accountId);
    return { session };
  });

  app.get('/v1/sessions', { preHandler: authMiddleware }, async (request) => {
    const limit = parseInt(request.query.limit) || 100;
    const sessions = listSessions(request.accountId, limit);
    return { sessions };
  });

  app.get('/v1/sessions/:id', { preHandler: authMiddleware }, async (request, reply) => {
    const session = getSession(request.params.id);
    if (!session) return reply.code(404).send({ error: 'Session not found' });
    return { session };
  });

  app.post('/v1/sessions/:id/messages', { preHandler: authMiddleware }, async (request) => {
    const sessionId = request.params.id;
    const { messages } = request.body || {};
    if (!messages || !Array.isArray(messages)) return { ok: true };

    for (const msg of messages) {
      const { id: msgId, seq } = addSessionMessage(sessionId, msg);

      // Push via Socket.IO to session subscribers
      if (socketIO) {
        socketIO.to(`session:${sessionId}`).emit('update', {
          id: msgId,
          seq,
          body: {
            t: 'new-message',
            sid: sessionId,
            message: { id: msgId, seq, content: { t: 'encrypted', c: msg } },
          },
          createdAt: Date.now(),
        });
      }
    }
    return { ok: true };
  });

  // ─── Machines ───

  app.post('/v1/machines', { preHandler: authMiddleware }, async (request) => {
    const { id, metadata, daemonState, dataEncryptionKey } = request.body || {};
    const machine = upsertMachine(id, metadata, daemonState, dataEncryptionKey, request.accountId);
    return { machine };
  });

  app.get('/v1/machines', { preHandler: authMiddleware }, async (request) => {
    const machines = listMachines(request.accountId);
    return { machines };
  });

  // ─── Vendor Tokens (optional) ───

  app.post('/v1/connect/:vendor/register', { preHandler: authMiddleware }, async (request) => {
    const { vendor } = request.params;
    const { token } = request.body || {};
    setVendorToken(request.accountId, vendor, token);
    return { ok: true };
  });

  app.get('/v1/connect/:vendor/token', { preHandler: authMiddleware }, async (request) => {
    const token = getVendorToken(request.accountId, request.params.vendor);
    return { token };
  });

  // ─── Push Tokens (stub for v1 compat) ───

  app.get('/v1/push-tokens', { preHandler: authMiddleware }, async () => {
    return { tokens: [] };
  });

  // ─── Content Queue (single source: nerve/state/content_queue.json) ───

  // Optional content-queue integration (a sibling orchestrator). Configure via
  // NERVE_DIR; the content endpoints no-op if the directory/script isn't present.
  const NERVE_DIR = process.env.NERVE_DIR || join(process.env.HOME || '', 'Documents/Workspace/nerve');
  const CONTENT_PM = join(NERVE_DIR, 'content_pm.py');

  async function runContentPM(args, timeoutMs = 8000) {
    const { execFile } = await import('child_process');
    return new Promise((resolve, reject) => {
      // content_pm.py refuses bare `python3 content_pm.py` (nerve _nerve_guard):
      // it must run via the `nerve` wrapper OR an authorized caller that declares
      // NERVE_CLI=1. The relay is authorized — set it so the guard passes.
      const env = { ...process.env, NERVE_CLI: '1' };
      execFile('python3', [CONTENT_PM, ...args], { timeout: timeoutMs, env }, (err, stdout, stderr) => {
        if (err) return reject(new Error(stderr || err.message));
        resolve(stdout);
      });
    });
  }

  async function listStatus(status) {
    const stdout = await runContentPM(['list', status, '--json']);
    // A non-JSON stdout means content_pm errored / printed a warning / was
    // killed mid-write. Do NOT coerce that to `[]` — an empty array is
    // indistinguishable from "genuinely zero items" and used to blank the
    // morph list (whole-page flash). Surface it so the caller serves last-good.
    try { return JSON.parse(stdout); }
    catch { throw new Error(`content_pm list ${status} returned non-JSON: ${String(stdout).slice(0, 200)}`); }
  }

  // Last-known-good read cache. The morph Drafts/Asks tabs poll these endpoints
  // every 10s; content_pm is a python subprocess under an 8s timeout, so a single
  // slow/locked run used to return `{drafts:[]}` and blank the list, then the next
  // poll restored it — the "整页每10s闪一次" the user reported. On error we now
  // serve the last successful payload (marked `stale`) instead of an empty list,
  // so a populated list never blanks. Only a cold failure (never succeeded) 503s.
  const _lastGood = { drafts: null, scheduled: null, asks: null };

  // 2026-05-19: hydrate a queue item with the actual draft text so the morph
  // Drafts tab can show body + target + angle without a second fetch.
  // Reads source_path .md, splits frontmatter, extracts `# Post N` / `# Reply`
  // fenced blocks (joined). Falls back to raw body if no fenced blocks
  // (single-post drafts often have plain prose under frontmatter).
  async function enrichDraft(item) {
    if (!item || !item.source_path) return item;
    try {
      const { readFileSync } = await import('fs');
      const raw = readFileSync(item.source_path, 'utf-8');
      let body = raw;
      const fm = {};
      if (raw.startsWith('---\n')) {
        const end = raw.indexOf('\n---\n', 4);
        if (end !== -1) {
          for (const line of raw.slice(4, end).split('\n')) {
            const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*):\s*(.*)$/);
            if (m) fm[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
          }
          body = raw.slice(end + 5).replace(/^\n+/, '');
        }
      }
      // Pull every `# Post N` / `# Reply` heading's first fenced block.
      const headerRe = /^# (?:Post|Reply)\b[^\n]*$/gm;
      const blocks = [];
      let h;
      while ((h = headerRe.exec(body)) !== null) {
        const tail = body.slice(h.index + h[0].length);
        const fm2 = tail.match(/```[^\n]*\n([\s\S]*?)\n```/);
        if (fm2) blocks.push(fm2[1].trim());
      }
      const extracted = blocks.length ? blocks.join('\n\n---\n\n') : body.trim();
      const angleMatch = body.match(/Suggested angle:\s*(.+)/i);
      return {
        ...item,
        body: extracted,
        target_author: fm.source_handle || fm.target_author || fm.reply_target || '',
        angle: angleMatch ? angleMatch[1].trim() : '',
      };
    } catch {
      return item;
    }
  }

  // 2026-05-16: real-time push to Nerve session (instead of TG / inbox poll).
  // Reads nerve.lock for pane_id, sends a short prompt via wezterm CLI.
  async function notifyNerve(line) {
    try {
      const { execFile } = await import('child_process');
      const { readFileSync } = await import('fs');
      const lock = JSON.parse(readFileSync(join(NERVE_DIR, 'state/nerve.lock'), 'utf-8'));
      const paneId = lock.pane_id;
      if (!paneId) return;
      await new Promise(res => execFile('wezterm', ['cli', 'send-text',
          '--pane-id', String(paneId), '--no-paste', `[morph] ${line}\n`],
        { timeout: 3000 }, () => res()));
    } catch {}
  }

  // 2026-05-28 approval-batch debounce. Each tap on approve/reject in the
  // morph webapp used to fire `notifyNerve` immediately — one keystroke per
  // tap into the Nerve input box, which spammed the orchestrator. User
  // reviews in ~5min bursts, so we coalesce all events from the FIRST tap
  // of a batch over a 5min window and emit a single consolidated line like
  //   `[morph] approved c_8d20, c_9ca2 · rejected c_91a3`
  // using the nerve dispatch.send_text 3-step pattern (paste → 0.5s sleep →
  // --no-paste raw \r). New taps within the window DO NOT reset the timer
  // (the user explicitly wants "first event starts the clock"). The window
  // can be force-flushed by POST /v1/drafts/flush-batch (e.g. user pressing
  // a Send-now button in the UI). Survives nothing across server restart —
  // unflushed events are dropped, which is acceptable: the morph drafts UI
  // already shows their done state, only the Nerve notification is lost.
  const _nerveBatch = { approved: [], rejected: [], firstAt: null, timer: null };
  const NERVE_BATCH_WINDOW_MS = 5 * 60_000;

  async function _flushNerveBatch(reason) {
    if (_nerveBatch.firstAt === null) return;
    if (_nerveBatch.timer) { clearTimeout(_nerveBatch.timer); _nerveBatch.timer = null; }
    const ap = _nerveBatch.approved.slice();
    const rj = _nerveBatch.rejected.slice();
    _nerveBatch.approved = [];
    _nerveBatch.rejected = [];
    _nerveBatch.firstAt = null;
    if (ap.length === 0 && rj.length === 0) return;
    const parts = [];
    if (ap.length) parts.push(`approved ${ap.join(', ')}`);
    if (rj.length) parts.push(`rejected ${rj.join(', ')}`);
    const line = `[morph] ${parts.join(' · ')}`;
    console.log(`[notifyNerve:batch] flush (${reason}) → ${line}`);
    try {
      const { execFile } = await import('child_process');
      const { readFileSync } = await import('fs');
      const lock = JSON.parse(readFileSync(join(NERVE_DIR, 'state/nerve.lock'), 'utf-8'));
      const paneId = lock.pane_id;
      if (!paneId) {
        console.log('[notifyNerve:batch] no pane_id in nerve.lock');
        return;
      }
      // Step 1: bracketed paste the consolidated line.
      await new Promise((res) => execFile('wezterm', ['cli', 'send-text', '--pane-id', String(paneId), line],
        { timeout: 5000 }, () => res()));
      // Step 2: server-side 0.5s sleep — let CC TUI settle the buffer.
      await new Promise((r) => setTimeout(r, 500));
      // Step 3: raw \r keystroke — what CC TUI reads as Submit.
      await new Promise((res) => execFile('wezterm', ['cli', 'send-text', '--pane-id', String(paneId), '--no-paste', '\r'],
        { timeout: 5000 }, () => res()));
    } catch (e) {
      console.log(`[notifyNerve:batch] error: ${e?.message || e}`);
    }
  }

  function enqueueNerveBatch(type, id) {
    if (type !== 'approved' && type !== 'rejected') return;
    _nerveBatch[type].push(String(id));
    if (_nerveBatch.firstAt === null) {
      _nerveBatch.firstAt = Date.now();
      _nerveBatch.timer = setTimeout(() => _flushNerveBatch('window-elapsed'), NERVE_BATCH_WINDOW_MS);
      console.log(`[notifyNerve:batch] window opened — flush in ${NERVE_BATCH_WINDOW_MS / 1000}s`);
    }
  }

  app.get('/v1/drafts', { preHandler: authMiddleware }, async (request, reply) => {
    try {
      const items = await listStatus('pending');
      const enriched = await Promise.all(items.map(enrichDraft));
      _lastGood.drafts = enriched;
      return { drafts: enriched };
    } catch (e) {
      console.error(`[/v1/drafts] ${e.message}`);
      if (_lastGood.drafts) return { drafts: _lastGood.drafts, stale: true, error: e.message };
      return reply.code(503).send({ error: e.message });
    }
  });

  app.get('/v1/schedule', { preHandler: authMiddleware }, async (request, reply) => {
    try {
      const items = await listStatus('scheduled');
      const enriched = await Promise.all(items.map(enrichDraft));
      _lastGood.scheduled = enriched;
      return { scheduled: enriched };
    } catch (e) {
      console.error(`[/v1/schedule] ${e.message}`);
      if (_lastGood.scheduled) return { scheduled: _lastGood.scheduled, stale: true, error: e.message };
      return reply.code(503).send({ error: e.message });
    }
  });

  app.get('/v1/posted', { preHandler: authMiddleware }, async () => {
    // Try queue first. content_pm archives published items off the queue
    // after some retention, so queue-published is often empty even when
    // there's real publish history — fall through to content_history.jsonl
    // (source-of-truth) when queue returns nothing.
    let items = [];
    try {
      items = await listStatus('published');
    } catch (e) {
      // proceed to history fallback
    }
    if (!items || items.length === 0) {
      try {
        const { readFileSync } = await import('fs');
        const histPath = join(NERVE_DIR, 'state/content_history.jsonl');
        const lines = readFileSync(histPath, 'utf-8').split('\n').filter(Boolean);
        const records = lines.slice(-50).reverse().map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
        // history records have BOTH `id` (hash like h_fdbb14 or
        // x_post::/path/…) AND `item_id` (the queue id like c_19a4).
        // Prefer item_id so the UI matches the queue language the user
        // sees in `nerve content list`. Fall back to `id` then to a
        // synthetic if both missing.
        const normalized = records.map(r => ({ ...r, id: r.item_id || r.id || `hist_${(r.source_path || '').slice(-12)}` }));
        const enriched = await Promise.all(normalized.map(enrichDraft));
        return { posted: enriched, fallback: 'history.jsonl' };
      } catch (e2) {
        return { posted: [], error: e2.message };
      }
    }
    try {
      const enriched = await Promise.all(items.map(enrichDraft));
      return { posted: enriched };
    } catch (e) {
      try {
        const { readFileSync } = await import('fs');
        const histPath = join(NERVE_DIR, 'state/content_history.jsonl');
        const lines = readFileSync(histPath, 'utf-8').split('\n').filter(Boolean);
        const records = lines.slice(-50).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
        const enriched2 = await Promise.all(records.map(enrichDraft));
        return { posted: enriched2, fallback: 'history.jsonl' };
      } catch (e2) {
        return { posted: [], error: e.message };
      }
    }
  });

  app.post('/v1/drafts/:id/approve', { preHandler: authMiddleware }, async (request, reply) => {
    try {
      const stdout = await runContentPM(['review', request.params.id, '--approve']);
      // 2026-05-28: batched debounce instead of per-tap notifyNerve spam.
      enqueueNerveBatch('approved', request.params.id);
      return { ok: true, message: stdout.trim() };
    } catch (e) {
      return reply.code(500).send({ error: e.message });
    }
  });

  app.post('/v1/drafts/:id/reject', { preHandler: authMiddleware }, async (request, reply) => {
    const reason = (request.body && request.body.reason) || 'user_rejected';
    try {
      const stdout = await runContentPM(['review', request.params.id, '--reject', '--reason', reason]);
      enqueueNerveBatch('rejected', request.params.id);
      return { ok: true, message: stdout.trim() };
    } catch (e) {
      return reply.code(500).send({ error: e.message });
    }
  });

  // 2026-05-28: manual flush — user pressed "send now" instead of waiting
  // for the 5min window to elapse. Also surface the current batch state.
  app.get('/v1/drafts/batch-state', { preHandler: authMiddleware }, async () => {
    return {
      approved: _nerveBatch.approved.slice(),
      rejected: _nerveBatch.rejected.slice(),
      firstAt: _nerveBatch.firstAt,
      windowEndsAt: _nerveBatch.firstAt ? _nerveBatch.firstAt + NERVE_BATCH_WINDOW_MS : null,
    };
  });
  app.post('/v1/drafts/flush-batch', { preHandler: authMiddleware }, async () => {
    const ap = _nerveBatch.approved.length;
    const rj = _nerveBatch.rejected.length;
    await _flushNerveBatch('manual');
    return { ok: true, flushed: { approved: ap, rejected: rj } };
  });

  // ─── User Asks (single source: nerve/state/user_asks.json) ───
  // Morph-native replacement for the retired `nerve user-ask add` CLI:
  // Nerve queues blocking questions, user answers from the phone Asks tab.
  // Resolution writes status=done + response + ts_resolved (the schema
  // ask_poller.py already polls), then we trigger ask_poller.py --once so
  // Nerve receives `[ASK RESOLVED <id>]` immediately instead of waiting up
  // to 5min for the next poll. The --once run also marks the ask seen, so
  // the standing 5min daemon poller won't double-fire the same resolution.
  const ASKS_FILE = join(NERVE_DIR, 'state/user_asks.json');

  async function readAsks() {
    const { readFileSync } = await import('fs');
    let raw;
    try {
      raw = readFileSync(ASKS_FILE, 'utf-8');
    } catch (e) {
      // No file yet = genuinely zero asks. Any other read error is real — surface it.
      if (e && e.code === 'ENOENT') return { asks: [] };
      throw e;
    }
    // A parse failure means a partial/corrupt write (the file is mid-update).
    // Throwing lets /v1/asks serve last-good instead of blanking the list.
    return JSON.parse(raw);
  }

  app.get('/v1/asks', { preHandler: authMiddleware }, async (request, reply) => {
    try {
      const data = await readAsks();
      const pending = (data.asks || [])
        .filter(a => a && a.status === 'pending')
        .map(a => ({
          id: a.id,
          title: a.title || '',
          detail: a.detail || '',
          tag: a.tag || '',
          ts_created: a.ts_created || '',
        }));
      _lastGood.asks = pending;
      return { asks: pending };
    } catch (e) {
      console.error(`[/v1/asks] ${e.message}`);
      if (_lastGood.asks) return { asks: _lastGood.asks, stale: true, error: e.message };
      return reply.code(503).send({ error: e.message });
    }
  });

  app.post('/v1/asks/:id/reply', { preHandler: authMiddleware }, async (request, reply) => {
    const id = request.params.id;
    const answer = (request.body && request.body.answer) || '';
    if (!answer.trim()) return reply.code(400).send({ error: 'answer required' });
    try {
      const { writeFileSync } = await import('fs');
      const data = await readAsks();
      const ask = (data.asks || []).find(a => a && a.id === id);
      if (!ask) return reply.code(404).send({ error: 'ask not found' });
      if (ask.status !== 'pending') return reply.code(409).send({ error: `ask already ${ask.status}` });
      // Match ask_poller.py's resolved-ask schema exactly (status=done).
      ask.status = 'done';
      ask.response = answer;
      ask.ts_resolved = new Date().toISOString();
      ask._resolved_via = 'morph';
      writeFileSync(ASKS_FILE, JSON.stringify(data, null, 2));
      // Fire the poller once for an immediate `[ASK RESOLVED <id>]` to Nerve.
      // Non-blocking — the standing daemon poller is the fallback if this fails.
      try {
        const { execFile } = await import('child_process');
        execFile('python3', [join(NERVE_DIR, 'ask_poller.py'), '--once'],
          { timeout: 8000 }, (err) => {
            if (err) console.log(`[asks] poller --once error: ${err.message}`);
          });
      } catch (e) {
        console.log(`[asks] poller spawn failed: ${e?.message || e}`);
      }
      return { ok: true, id, status: 'done' };
    } catch (e) {
      return reply.code(500).send({ error: e.message });
    }
  });

  // ─── Session-Machine binding ───
  // When daemon creates a session, it should also bind it to its machine
  app.post('/v1/sessions/:id/machine', { preHandler: authMiddleware }, async (request) => {
    const { machineId } = request.body || {};
    if (!machineId) return { error: 'machineId required' };
    setSessionMachine(request.params.id, machineId);
    return { ok: true };
  });

  return app;
}
