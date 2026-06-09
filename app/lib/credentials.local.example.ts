/**
 * credentials.local.example.ts — template for credentials.local.ts (gitignored).
 *
 * Copy to credentials.local.ts and fill with your own dev pairing creds. With no
 * credentials.local.ts present, the app runs unpaired and shows the pairing UI.
 */
import { fromBase64 } from './crypto';
import type { HappyCredentials } from './credentials';

export const DEV_CREDENTIALS: HappyCredentials = {
  token: 'YOUR_HAPPY_JWT',
  encryption: {
    type: 'dataKey',
    key: fromBase64('BASE64_MACHINE_KEY'),
    publicKey: fromBase64('BASE64_PUBLIC_KEY'),
    secretKey: fromBase64('BASE64_X25519_SECRET_KEY'),
    machineKey: fromBase64('BASE64_MACHINE_KEY'),
  },
};
