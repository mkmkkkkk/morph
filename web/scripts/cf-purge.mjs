#!/usr/bin/env node
/**
 * Cloudflare cache purge — post-build deploy step.
 *
 * Optional post-build deploy step for those serving the PWA behind Cloudflare.
 * If the HTML is edge-cached, this purges index.html / sw.js / manifest after a
 * build so visitors get the new shell immediately instead of waiting for expiry.
 *
 * Entirely env-driven and opt-in — it no-ops unless CLOUDFLARE_ZONE_ID +
 * credentials + MORPH_DOMAIN are set, so it is safe in any environment.
 *
 * Required env: CLOUDFLARE_ZONE_ID, MORPH_DOMAIN (e.g. app.example.com),
 *   and either CLOUDFLARE_API_TOKEN (Bearer) or CLOUDFLARE_EMAIL + CLOUDFLARE_API_KEY.
 * Skip flag: MORPH_SKIP_CF_PURGE=1.
 */
import https from 'node:https';
import process from 'node:process';

if (process.env.MORPH_SKIP_CF_PURGE === '1') {
  console.log('[cf-purge] skipped via MORPH_SKIP_CF_PURGE=1');
  process.exit(0);
}

const ZONE = process.env.CLOUDFLARE_ZONE_ID;
const DOMAIN = process.env.MORPH_DOMAIN;
if (!ZONE || !DOMAIN) {
  console.log('[cf-purge] skipped — set CLOUDFLARE_ZONE_ID + MORPH_DOMAIN to enable.');
  process.exit(0);
}
const FILES = ['/', '/index.html', '/manifest.json', '/sw.js'].map((p) => `https://${DOMAIN}${p}`);

const email = process.env.CLOUDFLARE_EMAIL;
const key = process.env.CLOUDFLARE_API_KEY || process.env.CLOUDFLARE_API_TOKEN;
if (!email || !key) {
  console.error('[cf-purge] FATAL: CLOUDFLARE_EMAIL or CLOUDFLARE_API_KEY/TOKEN missing from env.');
  process.exit(1);
}

// Strip proxy env so we hit api.cloudflare.com directly — some local HTTP
// proxies break the Cloudflare API TLS handshake.
for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) delete process.env[k];

const body = JSON.stringify({ files: FILES });

const req = https.request({
  hostname: 'api.cloudflare.com',
  path: `/client/v4/zones/${ZONE}/purge_cache`,
  method: 'POST',
  headers: {
    'x-auth-email': email,
    'x-auth-key': key,
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  },
  timeout: 15000,
}, (res) => {
  let data = '';
  res.setEncoding('utf8');
  res.on('data', (c) => { data += c; });
  res.on('end', () => {
    let j;
    try { j = JSON.parse(data); }
    catch (e) {
      console.error(`[cf-purge] FAIL — non-JSON response (${res.statusCode}): ${data.slice(0, 200)}`);
      process.exit(1);
    }
    if (res.statusCode === 200 && j.success) {
      console.log(`[cf-purge] OK — purged ${FILES.length} URLs at zone ${ZONE.slice(0, 8)}… id=${j.result?.id?.slice(0, 12) || 'n/a'}`);
      process.exit(0);
    }
    console.error(`[cf-purge] FAIL — http=${res.statusCode} errors=${JSON.stringify(j.errors || j)}`);
    process.exit(1);
  });
});

req.on('error', (e) => {
  console.error(`[cf-purge] FAIL — network: ${e.message}`);
  process.exit(1);
});
req.on('timeout', () => {
  req.destroy();
  console.error('[cf-purge] FAIL — timeout after 15s');
  process.exit(1);
});

req.write(body);
req.end();
