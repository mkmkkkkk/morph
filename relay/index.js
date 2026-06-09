import 'dotenv/config';
import { createServer } from 'http';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { appendFile } from 'node:fs/promises';
import { initStore } from './store.js';
import { buildServer } from './server.js';
import { setupSocketIO } from './socket.js';
import { registerClaudeAPI } from './claude.js';
import { buildProxyEnvs, createProxy } from './proxy.js';
import { verifyToken } from './auth.js';
import { startAskWatcher } from './ask-watcher.js';
import { warmActiveSessions } from './relay-core.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const PORT = parseInt(process.env.PORT) || 3000;
const DB_PATH = process.env.DB_PATH || './data/relay.db';

// 1. Init SQLite
console.log(`[relay] Initializing database at ${DB_PATH}`);
initStore(DB_PATH);

// 2. Create HTTP server first (Socket.IO needs it)
const httpServer = createServer();

// 3. Attach Socket.IO to the HTTP server
const io = setupSocketIO(httpServer);

// 4. Build Fastify app once with io reference
const app = await buildServer(io);

// 4b. Register v2 Claude direct API
const { authMiddleware } = await import('./auth.js');
registerClaudeAPI(app, io, authMiddleware);

// 4b-2. Diagnostic client-event log sink (2026-05-29) — UNAUTHENTICATED, capped.
// The PWA page + the service worker POST lifecycle/UI events here so we can tail
// a real device's actual behavior while debugging two bugs: (A) the "New version
// available" Refresh toast doing nothing / not dismissing, and (B) approval
// inputs that "can't be finished typing". Append-only NDJSON + console mirror
// (so `pm2 logs morph-relay` shows it too). The SW's fetch handler skips /v2/*,
// so these POSTs always hit the network (never the cache).
const CLIENTLOG_PATH = resolve(__dirname, 'data', 'client-events.log');
app.post('/v2/clientlog', async (request, reply) => {
  try {
    const b = (request.body && typeof request.body === 'object') ? request.body : {};
    const line = JSON.stringify({ srv: new Date().toISOString(), ...b }).slice(0, 4000);
    console.log('[clientlog]', line);
    await appendFile(CLIENTLOG_PATH, line + '\n').catch(() => {});
  } catch { /* logging must never 500 */ }
  reply.code(204).send();
});

// 4c. Serve web frontend static files (SPA fallback)
const webDistPath = resolve(__dirname, '../web/dist');
const fastifyStatic = await import('@fastify/static');
app.register(fastifyStatic.default, {
  root: webDistPath,
  prefix: '/',
  wildcard: true,
  // Take full control of Cache-Control (the module's default `public, max-age=0`
  // otherwise overrides setHeaders).
  cacheControl: false,
  setHeaders: (res, path) => {
    // index.html + the service worker must NEVER be cached: a cached sw.js makes
    // the old worker immortal (the browser can't see the update), pinning users
    // to a stale bundle — the 2026-05-29 "什么都没改" regression. Hashed /assets/*
    // are immutable → cache hard (speed + instant resume). Everything else short.
    if (path.endsWith('index.html') || path.endsWith('/sw.js') || path.endsWith('\\sw.js')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    } else if (path.includes('/assets/') || path.includes('\\assets\\')) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=3600');
    }
  },
});
// SPA fallback: non-API routes → index.html
app.setNotFoundHandler((req, reply) => {
  if (req.url.startsWith('/v1/') || req.url.startsWith('/v2/')) {
    reply.code(404).send({ error: 'Not Found' });
  } else {
    reply.header('Cache-Control', 'no-cache, no-store, must-revalidate').sendFile('index.html');
  }
});

await app.ready();

// 5. Set up transparent proxy for secondary relay environments
const proxyEnvs = buildProxyEnvs();
const proxy = createProxy(proxyEnvs);

if (proxyEnvs.size > 0) {
  console.log(`[relay] Proxy enabled for envs: ${[...proxyEnvs.keys()].join(', ')}`);

  // Must prepend so proxy intercepts upgrades before socket.io
  httpServer.prependListener('upgrade', (req, socket, _head) => {
    if (!req.url?.startsWith('/relay-proxy/')) return;
    // Auth: accept token from query param (proxy-rewritten) or Authorization header
    const qs = req.url.includes('?') ? req.url.split('?')[1] : '';
    const qToken = new URLSearchParams(qs).get('token') || '';
    const hToken = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
    if (!verifyToken(qToken || hToken)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    proxy.handleUpgrade(req, socket, _head);
  });
}

// 6. Route HTTP requests — proxy first, then Fastify
httpServer.on('request', (req, res) => {
  if (proxyEnvs.size > 0 && req.url?.startsWith('/relay-proxy/')) {
    const token = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
    if (!verifyToken(token)) { res.writeHead(401); res.end('Unauthorized'); return; }
    if (proxy.handleRequest(req, res)) return;
  }
  app.routing(req, res);
});

// 6. Start
httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`[relay] Morph Relay Server running on port ${PORT}`);
  console.log(`[relay] REST API v1: http://0.0.0.0:${PORT}/v1/ (Happy compat)`);
  console.log(`[relay] REST API v2: http://0.0.0.0:${PORT}/v2/claude/ (direct)`);
  console.log(`[relay] Socket.IO: ws://0.0.0.0:${PORT}/v1/updates`);
  if (process.env.STATIC_TOKEN) {
    console.log(`[relay] Static token auth enabled`);
  }
  // Web Push triggers for Nerve asks + content drafts (server-side file watch).
  startAskWatcher();
  // Warm the active-session snapshot off the request path so the first
  // /v2/claude/sessions request after a reboot finds a cache instead of paying
  // the cold ps/lsof/statSync build inline. See decision.md 2026-05-30.
  warmActiveSessions();
});
