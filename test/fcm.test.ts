import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import type { Env as RelayEnv } from '../src/index';
import { parseServiceAccount } from '../src/push/fcm';
import { type PushSender, fcmOutcomeOf } from '../src/push/pushSender';
import { parseRegistration } from '../src/push/registry';
import type { FcmItem, PushItem } from '../src/push/types';
import { concat, hex, sha256 } from './bytes';
import { alarmAt, eventually, fakeBoard, fakeSender, meta, register, rows, setClock } from './fakes';

const T = hex('16c1df6a87aaeae336a68c3cb93442b2246922a2edaee096e2439ee205578c0a');
const H = hex('d91429cfba5c46b38cfeb129eb4f263b616323ad4d7c20aeb3430d641258e834');
/** An FCM registration token's shape: a prefix, a colon and base64url. */
const FCM = `dZ3x-Qk9TnS:APA91b${'Hk_7-q'.repeat(25)}`;
const NOW = 1_900_000_000_000;
const NOW_S = NOW / 1000;
const MIN = 60_000;

function b64(b: Uint8Array): string {
  return btoa(String.fromCharCode(...b));
}

describe('FCM registration', () => {
  it('takes an FCM token and an offline delay, nothing of APNs', () => {
    expect(parseRegistration(JSON.stringify({ fcm: FCM, offlineAfter: 30 }))).toEqual({
      env: 'production',
      device: null,
      offlineAfter: 30,
      startToken: null,
      activityToken: null,
      activityStartedAt: null,
      iosVersion: null,
      fcm: FCM,
    });
    expect(parseRegistration(JSON.stringify({ fcm: FCM }))?.offlineAfter).toBe(0);
    for (const bad of [
      { fcm: FCM, env: 'production' },
      { fcm: FCM, device: 'aa'.repeat(32) },
      { fcm: FCM, offlineAfter: 5 },
      { fcm: 'short:token' },
      { fcm: `${FCM} ` },
      { fcm: 'a'.repeat(1025) },
      { fcm: null },
    ]) {
      expect(parseRegistration(JSON.stringify(bad)), JSON.stringify(bad).slice(0, 60)).toBeNull();
    }
  });
});

/** A signed-in board with an Android phone (T) in slot 2 and a recording sender. */
async function androidBoard(offlineAfter = 0) {
  const b = await fakeBoard();
  await b.signIn();
  await b.roster([[2, H]]);
  await setClock(b.id, NOW);
  expect((await register(b.id, T, { fcm: FCM, offlineAfter })).status).toBe(204);
  return b;
}

describe('pushes to an Android phone', () => {
  it("a board's PUSH goes to FCM as data, high but class 0 normal; a dead token is forgotten", async () => {
    const b = await androidBoard();
    const blob = new Uint8Array(40).fill(7);
    let dead = false;
    const sender = await fakeSender(b.id, () => (dead ? 'gone' : 'sent'));
    b.send(concat(new Uint8Array([0, 6, 2, 1, 2, blob.length]), blob));
    b.send(concat(new Uint8Array([0, 6, 0, 1, 2, blob.length]), blob));
    await eventually(async () => (await sender.items()).length === 2);
    const [urgent, quiet] = (await sender.items()) as unknown as FcmItem[];
    expect(urgent).toEqual({ service: 'fcm', token: FCM, priority: 'high', ttlS: 86_400, data: { b: b.id, c: '2', d: b64(blob) } });
    expect(quiet.priority).toBe('normal');
    dead = true;
    b.send(concat(new Uint8Array([0, 6, 1, 1, 2, blob.length]), blob));
    await eventually(async () => (await rows(b.id, 'registration')).length === 0);
  });

  it('the offline push goes to FCM with the last-seen time and the collapse key', async () => {
    const b = await androidBoard(30);
    const sender = await fakeSender(b.id);
    b.ws.close(1000);
    await b.closed;
    await eventually(async () => (await meta(b.id, 'last_seen')) === NOW_S);
    await alarmAt(b.id, NOW + 30 * MIN);
    expect((await sender.items()) as unknown as FcmItem[]).toEqual([
      { service: 'fcm', token: FCM, priority: 'high', ttlS: 86_400, collapseKey: `${b.id}-offline`, data: { b: b.id, k: 'offline', t: String(NOW_S) } },
    ]);
  });
});

/** A test service account with a new RSA key: its JSON and the public key. */
async function testAccount(): Promise<{ json: string; publicKey: CryptoKey }> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const der = new Uint8Array((await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer);
  const pem = `-----BEGIN PRIVATE KEY-----\n${b64(der).match(/.{1,64}/g)!.join('\n')}\n-----END PRIVATE KEY-----\n`;
  const json = JSON.stringify({
    type: 'service_account',
    project_id: 'test-project',
    private_key: pem,
    client_email: 'sender@test-project.example',
    token_uri: 'https://oauth.example/token',
  });
  return { json, publicKey: pair.publicKey };
}

const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

interface Google {
  /** The JWTs traded for access tokens. */
  assertions: string[];
  /** The FCM requests: their access token and body. */
  messages: { url: string; auth: string; body: unknown }[];
}

/** The one sender with the test account, a clock at NOW, and a fake Google; `fcm(n)` answers the n-th message. */
async function fakeGoogle(json: string, fcm: (n: number) => [number, string?] = () => [200]): Promise<Google> {
  const g: Google = { assertions: [], messages: [] };
  await runInDurableObject((env as unknown as RelayEnv).PUSH.getByName('apns'), async (o: PushSender, state) => {
    await state.storage.deleteAll();
    o.access = null;
    (o as unknown as { env: RelayEnv }).env = { ...(env as unknown as RelayEnv), FCM_SERVICE_ACCOUNT: json };
    o.clock = () => NOW;
    o.sleep = async () => {};
    o.fetchGoogle = async (r) => {
      if (r.url === 'https://oauth.example/token') {
        g.assertions.push(new URLSearchParams(await r.text()).get('assertion')!);
        return Response.json({ access_token: `access-${g.assertions.length}`, expires_in: 3599, token_type: 'Bearer' });
      }
      const n = g.messages.length;
      g.messages.push({ url: r.url, auth: r.headers.get('authorization') ?? '', body: await r.json() });
      const [status, code] = fcm(n);
      return status === 200 ? Response.json({ name: 'projects/test-project/messages/1' }) : Response.json({ error: { code: status, status: 'X', details: code ? [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: code }] : [] } }, { status });
    };
  });
  return g;
}

const ITEM: FcmItem = { service: 'fcm', token: FCM, priority: 'high', ttlS: 86_400, data: { b: 'board', c: '1', d: 'AAEC' } };
const send = (items: PushItem[]) => (env as unknown as RelayEnv).PUSH.getByName('apns').send(items);

describe('the FCM sender', () => {
  it('reads the service account from the secret', () => {
    expect(parseServiceAccount(JSON.stringify({ type: 'service_account', project_id: 'p', client_email: 'e', private_key: 'k' }))).toEqual({
      projectId: 'p',
      clientEmail: 'e',
      privateKey: 'k',
      tokenUri: 'https://oauth2.googleapis.com/token',
    });
    for (const bad of [undefined, '', 'test-account', '{"type":"authorized_user"}']) expect(parseServiceAccount(bad)).toBeNull();
  });

  it('signs an RS256 JWT for an access token, keeps it, and sends the message with it', async () => {
    const { json, publicKey } = await testAccount();
    const g = await fakeGoogle(json);
    expect(await send([ITEM])).toEqual(['sent']);
    expect(await send([ITEM, { ...ITEM, priority: 'normal', collapseKey: 'board-offline' }])).toEqual(['sent', 'sent']);
    // One access token for all three.
    expect(g.assertions).toHaveLength(1);
    const [head, claims, sig] = g.assertions[0].split('.');
    expect(JSON.parse(new TextDecoder().decode(fromB64url(head)))).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(new TextDecoder().decode(fromB64url(claims)))).toEqual({
      iss: 'sender@test-project.example',
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth.example/token',
      iat: NOW_S,
      exp: NOW_S + 3600,
    });
    expect(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', publicKey, fromB64url(sig), new TextEncoder().encode(`${head}.${claims}`))).toBe(true);
    expect(g.messages[0]).toEqual({
      url: 'https://fcm.googleapis.com/v1/projects/test-project/messages:send',
      auth: 'Bearer access-1',
      body: { message: { token: FCM, data: ITEM.data, android: { priority: 'high', ttl: '86400s' } } },
    });
    expect((g.messages[2].body as { message: { android: unknown } }).message.android).toEqual({ priority: 'normal', ttl: '86400s', collapse_key: 'board-offline' });
  });

  it('a dead token is gone; a refused access token is replaced once; a 5xx tried once more', async () => {
    const { json } = await testAccount();
    const g = await fakeGoogle(json, (n) => [[404, 'UNREGISTERED'], [403, 'SENDER_ID_MISMATCH'], [401], [200], [503], [503]][n] as [number, string?]);
    expect(await send([ITEM])).toEqual(['gone']);
    expect(await send([ITEM])).toEqual(['gone']);
    expect(await send([ITEM])).toEqual(['sent']);
    expect(g.messages.map((m) => m.auth).slice(2)).toEqual(['Bearer access-1', 'Bearer access-2']);
    expect(await send([ITEM])).toEqual(['failed']);
    expect(g.messages).toHaveLength(6);
    for (const [status, code, outcome] of [
      [400, 'INVALID_ARGUMENT', 'failed'],
      [429, 'QUOTA_EXCEEDED', 'retry'],
      [0, null, 'retry'],
    ] as const) {
      expect(fcmOutcomeOf(status, code)).toBe(outcome);
    }
  });

  it('APNs and FCM items in one call each get their own answer, in order', async () => {
    const { json } = await testAccount();
    await fakeGoogle(json, () => [404, 'UNREGISTERED']);
    await runInDurableObject((env as unknown as RelayEnv).PUSH.getByName('apns'), (o: PushSender) => {
      o.fetchApns = async () => new Response(null, { status: 200 });
    });
    const apns = { env: 'sandbox' as const, token: 'aa'.repeat(32), pushType: 'alert' as const, expiration: NOW_S + 60, payload: {} };
    // The test APNs key is not a real key: its items fail, but FCM's items get answers.
    expect(await send([apns, ITEM, apns])).toEqual(['failed', 'gone', 'failed']);
  });
});
