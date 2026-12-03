// Firebase Cloud Messaging's HTTP v1 API, for Android phones. The relay authenticates with a Google
// service account (the FCM_SERVICE_ACCOUNT secret, the JSON key file from Firebase). The relay signs
// an RS256 JWT with the account's private key and trades it for a one-hour OAuth access token.
// Each message carries that token. The relay reads the project id, the account's email and the
// key from the secret at run time.

import { base64, base64url, fromBase64 } from '../bytes';
import type { FcmItem } from './types';

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
/** The sender replaces an access token when less than this time remains (Google gives an hour). */
export const ACCESS_TOKEN_MARGIN_S = 300;

/** What the relay uses of the service account's JSON key file. */
export interface ServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
  tokenUri: string;
}

/** The service account in the secret, or null when it is not a service account key file. */
export function parseServiceAccount(json: string | undefined): ServiceAccount | null {
  try {
    const o = JSON.parse(json ?? '') as Record<string, unknown>;
    const s = (k: string) => (typeof o[k] === 'string' && o[k] !== '' ? (o[k] as string) : null);
    const projectId = s('project_id');
    const clientEmail = s('client_email');
    const privateKey = s('private_key');
    const tokenUri = s('token_uri') ?? DEFAULT_TOKEN_URI;
    if (o.type !== 'service_account' || !projectId || !clientEmail || !privateKey || !tokenUri.startsWith('https://')) return null;
    return { projectId, clientEmail, privateKey, tokenUri };
  } catch {
    return null;
  }
}

/** The service account's RSA signing key, from its PKCS#8 PEM. */
export async function importGoogleKey(pem: string): Promise<CryptoKey> {
  const der = fromBase64(pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, ''));
  return crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
}

/** The JWT the relay trades for an access token: RS256, for FCM's scope, valid an hour. */
export async function googleJwt(key: CryptoKey, a: ServiceAccount, nowS: number): Promise<string> {
  const text = (o: object) => base64url(new TextEncoder().encode(JSON.stringify(o)));
  const head = `${text({ alg: 'RS256', typ: 'JWT' })}.${text({ iss: a.clientEmail, scope: SCOPE, aud: a.tokenUri, iat: nowS, exp: nowS + 3600 })}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(head));
  return `${head}.${base64url(new Uint8Array(sig))}`;
}

/** The request that trades the JWT for an access token. */
export function accessTokenRequest(a: ServiceAccount, jwt: string): Request {
  return new Request(a.tokenUri, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }).toString(),
  });
}

/** The request for one message. */
export function fcmRequest(item: FcmItem, projectId: string, accessToken: string): Request {
  const android = {
    priority: item.priority,
    ttl: `${item.ttlS}s`,
    ...(item.collapseKey ? { collapse_key: item.collapseKey } : {}),
  };
  return new Request(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`, {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ message: { token: item.token, data: item.data, android } }),
  });
}

/**
 * FCM's error code from an error answer: the `FcmError` detail's `errorCode` (UNREGISTERED…), or
 * else the error's `status`. The log gets only upper-case words.
 */
export async function fcmErrorOf(r: Response): Promise<string | null> {
  try {
    const j = (await r.json()) as { error?: { status?: unknown; details?: { errorCode?: unknown }[] } };
    const code = j.error?.details?.find((d) => typeof d?.errorCode === 'string')?.errorCode ?? j.error?.status;
    return typeof code === 'string' && /^[A-Z_]{1,40}$/.test(code) ? code : null;
  } catch {
    return null;
  }
}

/** What an Android phone's message carries, before the relay adds its token, TTL and collapse key. */
export interface FcmMessage {
  priority: 'high' | 'normal';
  data: Record<string, string>;
}

/**
 * The message for one phone's blob of a PUSH: the board id, the class and the blob. The class sets
 * the app's channel and the fixed text that the app shows if it cannot decrypt the blob. Class 0 is
 * not urgent.
 */
export function fcmForBlob(cls: 0 | 1 | 2 | 3, boardId: string, blob: Uint8Array): FcmMessage {
  return { priority: cls === 0 ? 'normal' : 'high', data: { b: boardId, c: String(cls), d: base64(blob) } };
}

/** The relay's own "heater offline" message (`seenS`: when the relay last saw the board), not encrypted. */
export function fcmForOffline(boardId: string, seenS: number): FcmMessage {
  return { priority: 'high', data: { b: boardId, k: 'offline', t: String(seenS) } };
}
