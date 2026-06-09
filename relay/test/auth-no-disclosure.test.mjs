// Regression: /v1/auth/request must NEVER hand a token to an unauthenticated caller.
//
// Before this fix the relay, when STATIC_TOKEN was configured, auto-approved ANY
// publicKey and returned the static token in the response body — so anyone on the
// public internet (localhost) could POST {publicKey:"x"} → receive the token
// → drive /v2/claude/send = arbitrary command execution on the owner's Mac. The PWA
// never uses this endpoint (it stores a manually-pasted token in localStorage), so
// the auto-dispense was pure attack surface. This test pins it shut.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initStore } from '../store.js';
import { buildServer } from '../server.js';

test('POST /v1/auth/request never returns a token to an unauthenticated caller', async () => {
  process.env.STATIC_TOKEN = 'test-static-secret-value';
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-value';
  initStore(':memory:'); // required: the handler hits the auth-request store
  const app = await buildServer(null);
  await app.ready();

  const res = await app.inject({
    method: 'POST',
    url: '/v1/auth/request',
    payload: { publicKey: 'attacker-supplied-key' },
  });

  const body = res.json();
  // It may report state, but it must NOT leak a credential.
  assert.equal(body.token, undefined, `auth/request leaked a token: ${JSON.stringify(body)}`);
  assert.notEqual(body.state, 'authorized', 'auth/request auto-authorized an unknown caller');
  await app.close();
});
