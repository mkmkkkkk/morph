// Regression: the public auth endpoint is rate-limited by REAL client IP, and
// genuinely-local (loopback, no proxy header) traffic is exempt.
//
// Two prior traps this pins shut:
//  1. Behind cloudflared, req.ip is always 127.0.0.1, so keying on req.ip + a
//     localhost allowList meant NO limit for any public user. We key on
//     CF-Connecting-IP and only exempt loopback-without-proxy-header.
//  2. @fastify/rate-limit reads per-route config via an onRoute hook installed at
//     plugin init. buildServer must AWAIT app.register(rateLimit) before defining
//     routes or the per-route limit is silently dropped (13x200 instead of 429).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initStore } from '../store.js';
import { buildServer } from '../server.js';

const hammer = async (app, headers) => {
  const codes = [];
  for (let i = 0; i < 13; i++) {
    const r = await app.inject({
      method: 'POST', url: '/v1/auth/request',
      headers: { 'content-type': 'application/json', ...headers },
      payload: { publicKey: 'x' },
    });
    codes.push(r.statusCode);
  }
  return codes;
};

test('public client (CF-Connecting-IP) is rate-limited; loopback is exempt', async () => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
  initStore(':memory:');
  const app = await buildServer(null);
  await app.ready();

  const pub = await hammer(app, { 'cf-connecting-ip': '203.0.113.7' });
  const local = await hammer(app, {}); // direct loopback, no proxy header

  assert.ok(pub.includes(429), `public IP must hit 429 (auth limit 10/min); got ${pub.join(',')}`);
  assert.equal(pub.filter((c) => c === 429).length >= 1, true);
  assert.equal(local.every((c) => c !== 429), true, `loopback must never be limited; got ${local.join(',')}`);

  await app.close();
});
