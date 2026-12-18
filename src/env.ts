// The Worker's bindings and settings (wrangler.jsonc), and what they turn on.

import type { BoardRoom } from './boardRoom';
import type { PushSender } from './push/pushSender';

export interface Env {
  BOARD: DurableObjectNamespace<BoardRoom>;
  /** The one push sender (named "push"), for APNs and FCM. */
  PUSH: DurableObjectNamespace<PushSender>;
  BOARD_CONNECTS: RateLimit;
  APP_CONNECTS: RateLimit;
  /** PUSH messages per board id. */
  PUSH_RATE: RateLimit;
  /** One data point per push answer kind (service, answer, count), for a daily check of the sends. */
  PUSH_STATS: AnalyticsEngineDataset;
  /** The app's bundle id, the APNs topic. */
  BUNDLE_ID: string;
  /** "1" when Apple grants the Critical Alerts entitlement: then the relay sends class 3 as critical. */
  CRITICAL_ALERTS?: string;
  /** The push services this relay offers, comma-separated: "apns", "fcm". Empty or unset: none. */
  PUSH_SERVICES?: string;
  /** The relay's commit, set at deploy (`--var COMMIT:<commit>`), for `GET /v1/version`. */
  COMMIT?: string;
  /** Days the relay keeps a board's roster and registrations after it last saw the board (default 400). */
  FORGET_DAYS?: string;
  /** "0": the relay logs errors only, not events. */
  EVENT_LOGS?: string;
  /** The APNs signing key (.p8), its key id and the team id. Secrets; only the push sender reads them. */
  APNS_KEY_P8?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  /** The Firebase service account's JSON key file, for FCM (Android). A secret; only the push sender reads it. */
  FCM_SERVICE_ACCOUNT?: string;
}

function services(env: Env): string[] {
  return (env.PUSH_SERVICES ?? '').split(',').map((s) => s.trim());
}

/** Whether this relay sends to iPhones. */
export function apnsAvailable(env: Env): boolean {
  return services(env).includes('apns');
}

/** Whether this relay sends to Android phones. */
export function fcmAvailable(env: Env): boolean {
  return services(env).includes('fcm');
}

/** Whether this relay sends pushes at all. */
export function pushAvailable(env: Env): boolean {
  return apnsAvailable(env) || fcmAvailable(env);
}

/** How long the relay keeps a board that it does not see (ms). */
export function forgetMs(env: Env): number {
  const days = Number(env.FORGET_DAYS);
  return (Number.isInteger(days) && days > 0 ? days : 400) * 24 * 3600 * 1000;
}

/** Whether the relay logs events (else errors only). */
export function eventLogs(env: Env): boolean {
  return env.EVENT_LOGS !== '0';
}
