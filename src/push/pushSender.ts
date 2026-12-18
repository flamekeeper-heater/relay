// The one object that talks to APNs and FCM (named "push"). Every board's room gives it its items
// through RPC, so all rooms share one APNs provider token and one FCM access token. The object keeps
// these tokens in its storage across restarts and deploys. A relay that shares its APNs key with
// another deployment must share this object too (wrangler.jsonc, `script_name`). The reason: Apple
// refuses new tokens for a key more often than every 20 minutes. The object answers one outcome per
// item. It logs counts per APNs and FCM answer, never a board id, a token or a payload, and writes
// the same counts to Workers Analytics Engine (`PUSH_STATS`). Only this object reads the push secrets.

import { DurableObject } from 'cloudflare:workers';
import { type Env, eventLogs } from '../env';
import { TOKEN_MIN_S, TOKEN_REUSE_S, apnsJwt, apnsRequest, importApnsKey } from './apns';
import { ACCESS_TOKEN_MARGIN_S, type ServiceAccount, accessTokenRequest, fcmErrorOf, fcmRequest, googleJwt, importGoogleKey, parseServiceAccount } from './fcm';
import { type ApnsItem, type PushOutcome, type FcmItem, type PushItem, isFcm } from './types';

/** After a 429 or 5xx (or no answer), the sender tries once more after this time. */
const RETRY_MS = 2000;

/** What one APNs answer means for the push: `retry` once for 429, 5xx and no answer. */
export function outcomeOf(status: number, reason: string | null): PushOutcome | 'retry' {
  if (status === 200) return 'sent';
  if (status === 410) return 'gone';
  if (status === 400 && (reason === 'BadDeviceToken' || reason === 'DeviceTokenNotForTopic')) return 'gone';
  if (status === 0 || status === 429 || status >= 500) return 'retry';
  return 'failed';
}

/** What one FCM answer means: `reauth` once for 401 (the access token), `retry` once for 429, 5xx and no answer. */
export function fcmOutcomeOf(status: number, code: string | null): PushOutcome | 'retry' | 'reauth' {
  if (status === 200) return 'sent';
  if (code === 'UNREGISTERED' || code === 'SENDER_ID_MISMATCH' || status === 404) return 'gone';
  if (status === 401) return 'reauth';
  if (status === 0 || status === 429 || status >= 500) return 'retry';
  return 'failed';
}

/** An FCM access token, the service account it is for and when it expires (UTC seconds). */
interface AccessToken {
  email: string;
  token: string;
  exp: number;
}

/** A provider token, the key id it was signed with and when (UTC seconds). */
interface ProviderToken {
  kid: string;
  jwt: string;
  iat: number;
}

export class PushSender extends DurableObject<Env> {
  /** Milliseconds since the epoch; tests replace it. */
  clock: () => number = () => Date.now();
  /** Sends one request to APNs; tests replace it. */
  fetchApns: (r: Request) => Promise<Response> = (r) => fetch(r);
  /** Sends one request to Google (an access token or an FCM message); tests replace it. */
  fetchGoogle: (r: Request) => Promise<Response> = (r) => fetch(r);
  /** Waits before a retry; tests replace it. */
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms));
  /** The token in use (or its pending read or signature); null until first use, and in tests after a restart. */
  token: Promise<ProviderToken> | null = null;
  /** The FCM access token in use (or the fetch in progress); null until first use. */
  access: Promise<AccessToken> | null = null;

  async send(items: PushItem[]): Promise<PushOutcome[]> {
    const apns = items.flatMap((item, i) => (isFcm(item) ? [] : [{ item, i }]));
    const fcm = items.flatMap((item, i) => (isFcm(item) ? [{ item, i }] : []));
    const outcomes: PushOutcome[] = items.map(() => 'failed');
    const [a, f] = await Promise.all([
      this.batch('apns', apns.map((x) => x.item), (item, counts) => this.one(item, counts)),
      this.batch('fcm', fcm.map((x) => x.item), (item, counts) => this.fcmOne(item, counts)),
    ]);
    apns.forEach((x, k) => (outcomes[x.i] = a[k]));
    fcm.forEach((x, k) => (outcomes[x.i] = f[k]));
    return outcomes;
  }

  /** Sends one service's items and logs its answer counts. Each outcome is 'failed' if its key cannot sign. */
  private async batch<T>(service: 'apns' | 'fcm', items: T[], one: (item: T, counts: Record<string, number>) => Promise<PushOutcome>): Promise<PushOutcome[]> {
    if (items.length === 0) return [];
    const counts: Record<string, number> = {};
    try {
      const outcomes = await Promise.all(items.map((item) => one(item, counts)));
      this.record(service, counts);
      return outcomes;
    } catch (e) {
      // The key did not import or sign, or no access token came: the sender can send nothing.
      console.log({ event: `${service} failed`, error: e instanceof Error ? e.name : 'unknown' });
      this.env.PUSH_STATS.writeDataPoint({ blobs: [service, 'no key'], doubles: [items.length], indexes: [service] });
      return items.map(() => 'failed');
    }
  }

  /**
   * Logs and counts one batch's answers. A 401 or 403 that is not an expired APNs token means that
   * the service refuses the relay's key: every push fails until the key is fixed, so it is an error.
   */
  private record(service: 'apns' | 'fcm', counts: Record<string, number>): void {
    for (const [answer, n] of Object.entries(counts)) this.env.PUSH_STATS.writeDataPoint({ blobs: [service, answer], doubles: [n], indexes: [service] });
    const refused = Object.keys(counts).some((a) => /^40[13]\b/.test(a) && a !== '403 ExpiredProviderToken');
    if (refused) console.log({ event: `${service} refused the key`, answers: counts });
    else if (eventLogs(this.env)) console.log({ event: service, answers: counts });
  }

  /** The service account in the secret; a relay without it cannot send to FCM. */
  private account(): ServiceAccount {
    const a = parseServiceAccount(this.env.FCM_SERVICE_ACCOUNT);
    if (!a) throw new Error('no FCM service account');
    return a;
  }

  /**
   * The FCM access token: the stored one while it is for this account and has more than 5 minutes
   * left. Otherwise a new one, fetched once for all callers. `refused`: the token that FCM just
   * refused (401).
   */
  private async accessToken(a: ServiceAccount, nowS: number, refused?: string): Promise<AccessToken> {
    for (;;) {
      const current = (this.access ??= this.storedAccess(a, nowS));
      const t = await current;
      if (t.email === a.clientEmail && t.exp - nowS > ACCESS_TOKEN_MARGIN_S && t.token !== refused) return t;
      if (this.access === current) this.access = this.newAccess(a, nowS);
    }
  }

  private async storedAccess(a: ServiceAccount, nowS: number): Promise<AccessToken> {
    const t = await this.ctx.storage.get<AccessToken>('fcm_access');
    return t && t.email === a.clientEmail && t.exp - nowS > ACCESS_TOKEN_MARGIN_S ? t : this.newAccess(a, nowS);
  }

  private async newAccess(a: ServiceAccount, nowS: number): Promise<AccessToken> {
    try {
      const key = await importGoogleKey(a.privateKey);
      const r = await this.fetchGoogle(accessTokenRequest(a, await googleJwt(key, a, nowS)));
      const j = (await r.json().catch(() => ({}))) as { access_token?: unknown; expires_in?: unknown };
      if (r.status !== 200 || typeof j.access_token !== 'string' || typeof j.expires_in !== 'number') {
        console.log({ event: 'fcm access refused', status: r.status });
        throw new Error('no FCM access token');
      }
      const t = { email: a.clientEmail, token: j.access_token, exp: nowS + j.expires_in };
      await this.ctx.storage.put('fcm_access', t);
      return t;
    } catch (e) {
      this.access = null; // not kept: the next send tries again
      throw e;
    }
  }

  private async fcmOne(item: FcmItem, counts: Record<string, number>): Promise<PushOutcome> {
    const a = this.account();
    let refused: string | undefined;
    for (let attempt = 0; ; attempt++) {
      const { token } = await this.accessToken(a, Math.floor(this.clock() / 1000), refused);
      let status = 0; // no answer
      let code: string | null = null;
      try {
        const r = await this.fetchGoogle(fcmRequest(item, a.projectId, token));
        status = r.status;
        if (status !== 200) code = await fcmErrorOf(r);
        else await r.body?.cancel();
      } catch {
        // the count shows it as no answer
      }
      const answer = code ? `${status} ${code}` : String(status);
      counts[answer] = (counts[answer] ?? 0) + 1;
      const o = fcmOutcomeOf(status, code);
      if (o !== 'retry' && o !== 'reauth') return o;
      if (attempt > 0) return 'failed';
      // The sender replaces a refused access token and sends the message again immediately; all else waits 2 s.
      if (o === 'reauth') refused = token;
      else await this.sleep(RETRY_MS);
    }
  }

  /**
   * The provider token: the stored one while it is for this key and less than 50 minutes old.
   * Otherwise a new one, signed once for all callers. `refused`: the token that APNs just called
   * expired. The sender also replaces it, unless it is less than 20 minutes old.
   */
  private async providerToken(nowS: number, refused?: string): Promise<ProviderToken> {
    for (;;) {
      const current = (this.token ??= this.stored(nowS));
      const t = await current;
      const old = nowS - t.iat >= TOKEN_REUSE_S || (t.jwt === refused && nowS - t.iat >= TOKEN_MIN_S);
      if (!old) return t;
      if (this.token === current) this.token = this.signed(nowS);
    }
  }

  private async stored(nowS: number): Promise<ProviderToken> {
    const t = await this.ctx.storage.get<ProviderToken>('token');
    return t && t.kid === this.env.APNS_KEY_ID ? t : this.signed(nowS);
  }

  private async signed(nowS: number): Promise<ProviderToken> {
    const kid = this.env.APNS_KEY_ID ?? '';
    try {
      const key = await importApnsKey(this.env.APNS_KEY_P8 ?? '');
      const t = { kid, jwt: await apnsJwt(key, kid, this.env.APNS_TEAM_ID ?? '', nowS), iat: nowS };
      await this.ctx.storage.put('token', t);
      return t;
    } catch (e) {
      this.token = null; // not kept: the next send tries again
      throw e;
    }
  }

  private async one(item: ApnsItem, counts: Record<string, number>): Promise<PushOutcome> {
    let refused: string | undefined;
    for (let attempt = 0; ; attempt++) {
      const nowS = Math.floor(this.clock() / 1000);
      const { jwt } = await this.providerToken(nowS, refused);
      let status = 0; // no answer
      let reason: string | null = null;
      try {
        const r = await this.fetchApns(apnsRequest(item, this.env.BUNDLE_ID, jwt));
        status = r.status;
        if (status !== 200) reason = await reasonOf(r);
        else await r.body?.cancel();
      } catch {
        // the count shows it as no answer
      }
      const answer = reason ? `${status} ${reason}` : String(status);
      counts[answer] = (counts[answer] ?? 0) + 1;
      // The sender replaces an expired token and sends the push again immediately; all else waits 2 s.
      const expired = status === 403 && reason === 'ExpiredProviderToken';
      const o = expired ? 'retry' : outcomeOf(status, reason);
      if (o !== 'retry') return o;
      if (attempt > 0) return 'failed';
      if (expired) refused = jwt;
      else await this.sleep(RETRY_MS);
    }
  }
}

/** APNs' `reason` from an error answer's JSON body. The log gets only Apple's word characters. */
async function reasonOf(r: Response): Promise<string | null> {
  try {
    const j = (await r.json()) as { reason?: unknown };
    return typeof j.reason === 'string' && /^[A-Za-z]{1,40}$/.test(j.reason) ? j.reason : null;
  } catch {
    return null;
  }
}
