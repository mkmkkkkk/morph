#!/usr/bin/env node
/**
 * rotate-token.mjs — rotate the relay's STATIC_TOKEN to a strong random value.
 *
 * The static token authenticates the PWA against public command-exec endpoints.
 * The original static token was weak + guessable. This generates a 256-bit
 * url-safe token, rewrites relay/.env in place (timestamped .bak kept), and prints
 * the new token + next steps. It deliberately does NOT restart the relay or touch
 * the PWA — rotation is a coordinated act: the owner must re-enter the new token
 * on every device (PWA password gate → localStorage 'morph-auth') right after the
 * relay restarts, or the device is locked out. The worker bridge uses a SEPARATE
 * WORKER_TOKEN, so it is unaffected.
 *
 * Usage:
 *   node scripts/rotate-token.mjs            # rotate + write .env
 *   node scripts/rotate-token.mjs --dry-run  # show the new token + planned change, write nothing
 */
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ENV_PATH = resolve(__dirname, '..', '.env');
const dryRun = process.argv.includes('--dry-run');

const newToken = randomBytes(32).toString('base64url'); // 43 chars, url-safe, 256-bit

if (!existsSync(ENV_PATH)) {
  console.error(`[rotate-token] no .env at ${ENV_PATH} — create it first (see .env.example).`);
  process.exit(1);
}

const raw = readFileSync(ENV_PATH, 'utf-8');
const hasLine = /^STATIC_TOKEN=.*$/m.test(raw);
const updated = hasLine
  ? raw.replace(/^STATIC_TOKEN=.*$/m, `STATIC_TOKEN=${newToken}`)
  : (raw.endsWith('\n') ? raw : raw + '\n') + `STATIC_TOKEN=${newToken}\n`;

if (dryRun) {
  console.log('[rotate-token] DRY RUN — nothing written.');
  console.log(`  new STATIC_TOKEN would be: ${newToken}`);
  console.log(`  .env line: STATIC_TOKEN=${newToken}`);
  process.exit(0);
}

const bak = `${ENV_PATH}.bak-${new Date().toISOString().replace(/[:.]/g, '')}`;
copyFileSync(ENV_PATH, bak);
writeFileSync(ENV_PATH, updated);

console.log('[rotate-token] ✅ STATIC_TOKEN rotated.');
console.log(`  backup: ${bak}`);
console.log(`  new token: ${newToken}`);
console.log('  next steps (do them together to avoid a lockout window):');
console.log('    1. pm2 restart morph-relay');
console.log('    2. On each device: open the PWA, log out, re-enter the new token.');
console.log('    (worker bridge uses WORKER_TOKEN — unaffected.)');
