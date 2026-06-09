/**
 * Credential storage using expo-secure-store.
 *
 * Stores the HappyCoder pairing credentials (token + encryption keys)
 * in hardware-backed secure storage (Keychain on iOS, Keystore on Android).
 *
 * Two credential formats (matching ~/.happy/credentials.json):
 * - Legacy: { token, secret } → encryption via tweetnacl secretbox
 * - Modern: { token, encryption: { publicKey, machineKey } } → AES-256-GCM
 */

import { Platform } from 'react-native';
import { fromBase64, toBase64 } from './crypto';

const CRED_KEY = 'happy_credentials';

// expo-secure-store is not available on web — use localStorage fallback
const SecureStore = Platform.OS === 'web'
  ? {
      setItemAsync: async (key: string, value: string) => { localStorage.setItem(key, value); },
      getItemAsync: async (key: string) => localStorage.getItem(key),
      deleteItemAsync: async (key: string) => { localStorage.removeItem(key); },
    }
  : require('expo-secure-store');

export type EncryptionVariant = 'legacy' | 'dataKey';

export interface HappyCredentials {
  token: string;
  encryption: {
    type: EncryptionVariant;
    key: Uint8Array;        // 32-byte secret (legacy) or derived key
    publicKey?: Uint8Array; // Only for dataKey variant — the public key in daemon's access.key
    secretKey?: Uint8Array; // X25519 private key matching publicKey — for decrypting dataEncryptionKey
    machineKey?: Uint8Array;
  };
  serverUrl?: string;
  machineId?: string;
}

/** Raw JSON shape stored in SecureStore */
interface StoredCredentials {
  token: string;
  variant: EncryptionVariant;
  key: string;          // base64
  publicKey?: string;   // base64
  machineKey?: string;  // base64
  serverUrl?: string;
  machineId?: string;
}

/**
 * Save credentials to secure storage.
 */
export async function saveCredentials(creds: HappyCredentials): Promise<void> {
  const stored: StoredCredentials = {
    token: creds.token,
    variant: creds.encryption.type,
    key: toBase64(creds.encryption.key),
  };
  if (creds.encryption.publicKey) {
    stored.publicKey = toBase64(creds.encryption.publicKey);
  }
  if (creds.encryption.machineKey) {
    stored.machineKey = toBase64(creds.encryption.machineKey);
  }
  if (creds.serverUrl) {
    stored.serverUrl = creds.serverUrl;
  }
  if (creds.machineId) {
    stored.machineId = creds.machineId;
  }
  await SecureStore.setItemAsync(CRED_KEY, JSON.stringify(stored));
}

// DEV credentials are NEVER hardcoded here (this file is tracked, and was
// pushed to a public repo in the past — secrets in source = leak). Put real
// dev pairing creds in `credentials.local.ts` (gitignored). If that file is
// absent, dev simply runs unpaired and shows the pairing screen, same as prod.
// See credentials.local.example.ts for the shape.
let DEV_CREDENTIALS: HappyCredentials | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  DEV_CREDENTIALS = require('./credentials.local').DEV_CREDENTIALS ?? null;
} catch {
  DEV_CREDENTIALS = null;
}

/**
 * Load credentials from secure storage, falling back to local dev creds.
 *
 * Production path first: read the hardware-backed SecureStore entry written
 * during pairing. Only if nothing is stored do we fall back to the gitignored
 * `credentials.local.ts` (dev convenience) — and if that's absent too, return
 * null so the caller shows the pairing screen.
 *
 * Returns:
 *   Promise<HappyCredentials | null>: Stored creds, local dev creds, or null
 *     when the device is not paired.
 */
export async function loadCredentials(): Promise<HappyCredentials | null> {
  const raw = await SecureStore.getItemAsync(CRED_KEY);
  if (raw) {
    try {
      const stored = JSON.parse(raw) as StoredCredentials;
      return {
        token: stored.token,
        encryption: {
          type: stored.variant || 'dataKey',
          key: fromBase64(stored.key),
          ...(stored.publicKey ? { publicKey: fromBase64(stored.publicKey) } : {}),
          ...(stored.machineKey ? { machineKey: fromBase64(stored.machineKey) } : {}),
        },
        ...(stored.serverUrl ? { serverUrl: stored.serverUrl } : {}),
        ...(stored.machineId ? { machineId: stored.machineId } : {}),
      } as HappyCredentials;
    } catch {
      // Corrupt entry — fall through to dev creds / null rather than crash.
    }
  }
  return DEV_CREDENTIALS;
}

/**
 * Delete stored credentials (unpair).
 */
export async function deleteCredentials(): Promise<void> {
  await SecureStore.deleteItemAsync(CRED_KEY);
}

/**
 * Check if device is paired (has credentials).
 */
export async function isPaired(): Promise<boolean> {
  const raw = await SecureStore.getItemAsync(CRED_KEY);
  return raw !== null;
}

/** Alias for isPaired — matches spec interface */
export const hasCredentials = isPaired;

/**
 * Parse credentials from HappyCoder's ~/.happy/credentials.json format
 * (used when importing via QR code or manual entry).
 */
export function parseHappyCredentialsJson(json: string): HappyCredentials | null {
  try {
    const raw = JSON.parse(json);
    if (!raw.token) return null;

    // Legacy format: { token, secret }
    if (raw.secret && !raw.encryption) {
      return {
        token: raw.token,
        encryption: {
          type: 'legacy',
          key: fromBase64(raw.secret),
        },
      };
    }

    // Modern format: { token, encryption: { publicKey, machineKey } }
    if (raw.encryption?.publicKey && raw.encryption?.machineKey) {
      return {
        token: raw.token,
        encryption: {
          type: 'dataKey',
          key: fromBase64(raw.encryption.machineKey), // machineKey is the encryption key
          publicKey: fromBase64(raw.encryption.publicKey),
          machineKey: fromBase64(raw.encryption.machineKey),
        },
      };
    }

    return null;
  } catch {
    return null;
  }
}
