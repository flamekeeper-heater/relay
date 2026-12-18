// The board's sign-in: its public key must hash to the board id it dialled, and its signature
// must cover this connection's challenge and the host it dialled.

import { boardIdOf } from './boardId';
import { authSignedBytes, type Auth } from './wire';

/** Why the relay refuses this AUTH, or null when it passes. The reason goes to the board in the close. */
export async function authRefusal(a: Auth, challenge: Uint8Array, host: string, id: string): Promise<string | null> {
  if ((await boardIdOf(a.publicKey)) !== id) return 'bad id';
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey('raw', a.publicKey, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  } catch {
    return 'bad key'; // not a point on the curve
  }
  const ok = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, a.signature, authSignedBytes(challenge, host));
  // A close reason has at most 123 bytes. The host shows a self-hosted board that dials another name.
  return ok ? null : `bad signature for host ${host}`.slice(0, 123);
}
