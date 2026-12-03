// A phone's push registration calls. `Authorization: Bearer <base64url of its relay token T>`
// authenticates them:
// - `PUT /v1/app/<id>/push` replaces its registration with the JSON body; `DELETE` removes it.
// - `POST /v1/app/<id>/push/activity/end` tells that its card ended.
// - `PUT` / `DELETE /v1/app/<id>/push/widgets` set or clear its widget and control tokens (only the
//   widget extension calls it).
// The board's room keeps one row per roster slot, and keeps the widget tokens separately.

import { TOKEN_BYTES } from '../wire';
import type { ApnsEnv } from './types';

/** A phone's "heater offline" delays in minutes; 0 off. */
const OFFLINE_CHOICES: readonly unknown[] = [0, 30, 60, 180, 720, 1440];

/** The longest registration body, in bytes. */
export const REGISTRATION_MAX = 4096;

/** What a PUT registers: the whole registration. A missing key is null (or 0 for `offlineAfter`). */
export interface RegistrationBody {
  env: ApnsEnv;
  device: string | null;
  offlineAfter: number;
  startToken: string | null;
  activityToken: string | null;
  /** When the card behind `activityToken` started, UTC seconds; null without that token. */
  activityStartedAt: number | null;
  iosVersion: string | null;
  /** An Android phone's FCM registration token. With it, the APNs keys are all null and `env` is unused. */
  fcm: string | null;
}

/** An FCM registration token from Firebase: opaque, 32 to 1024 of these characters. */
const FCM_TOKEN = /^[A-Za-z0-9_:.-]{32,1024}$/;

/** An APNs token: 32 to 256 whole bytes, as lowercase hex. Apple sets no length; a simulator's push-to-start token is 128. */
const TOKEN = /^(?:[0-9a-f]{2}){32,256}$/;
const IOS_VERSION = /^\d{1,3}(?:\.\d{1,3}){1,2}$/;
const UTC_MAX = 0xffffffff;

export const isToken = (x: unknown): x is string => typeof x === 'string' && TOKEN.test(x);
const orNull = <T>(x: unknown, ok: (x: unknown) => x is T): T | null | undefined => (x === undefined || x === null ? null : ok(x) ? x : undefined);

function jsonObject(body: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(body);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function onlyKeys(o: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(o).every((k) => keys.includes(k));
}

/**
 * The registration in a PUT body, or null for anything but a JSON object of only the known keys
 * with allowed values, `env` and at least one token.
 */
export function parseRegistration(body: string): RegistrationBody | null {
  const o = jsonObject(body);
  if (o && 'fcm' in o) return parseFcmRegistration(o);
  if (!o || !onlyKeys(o, ['env', 'device', 'offlineAfter', 'startToken', 'activityToken', 'activityStartedAt', 'iosVersion'])) return null;
  const device = orNull(o.device, isToken);
  const startToken = orNull(o.startToken, isToken);
  const activityToken = orNull(o.activityToken, isToken);
  const startedAt = orNull(o.activityStartedAt, (x): x is number => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= UTC_MAX);
  const iosVersion = orNull(o.iosVersion, (x): x is string => typeof x === 'string' && IOS_VERSION.test(x));
  const offlineAfter = o.offlineAfter ?? 0;
  if (o.env !== 'sandbox' && o.env !== 'production') return null;
  if (device === undefined || startToken === undefined || activityToken === undefined || startedAt === undefined || iosVersion === undefined) return null;
  if (!OFFLINE_CHOICES.includes(offlineAfter)) return null;
  if (device === null && startToken === null && activityToken === null) return null;
  return {
    env: o.env,
    device,
    offlineAfter: offlineAfter as number,
    startToken,
    activityToken,
    activityStartedAt: activityToken === null ? null : startedAt,
    iosVersion,
    fcm: null,
  };
}

/** An Android phone's registration: its FCM token and its offline delay, nothing else. */
function parseFcmRegistration(o: Record<string, unknown>): RegistrationBody | null {
  const offlineAfter = o.offlineAfter ?? 0;
  if (!onlyKeys(o, ['fcm', 'offlineAfter']) || typeof o.fcm !== 'string' || !FCM_TOKEN.test(o.fcm) || !OFFLINE_CHOICES.includes(offlineAfter)) return null;
  return {
    env: 'production',
    device: null,
    offlineAfter: offlineAfter as number,
    startToken: null,
    activityToken: null,
    activityStartedAt: null,
    iosVersion: null,
    fcm: o.fcm,
  };
}

/** The most control tokens a phone registers (one per control kind). */
export const CONTROL_TOKENS_MAX = 4;

/** What a widgets PUT registers: the slot's widget token and control tokens, all replaced. */
export interface WidgetsBody {
  env: ApnsEnv;
  widgetToken: string | null;
  controlTokens: string[];
}

/** The widget and control tokens in a PUT body, or null: `env` and at least one token are required. */
export function parseWidgets(body: string): WidgetsBody | null {
  const o = jsonObject(body);
  if (!o || !onlyKeys(o, ['env', 'widgetToken', 'controlTokens'])) return null;
  const widgetToken = orNull(o.widgetToken, isToken);
  const controls = o.controlTokens ?? [];
  if (o.env !== 'sandbox' && o.env !== 'production') return null;
  if (widgetToken === undefined || !Array.isArray(controls) || controls.length > CONTROL_TOKENS_MAX || !controls.every(isToken)) return null;
  const controlTokens = [...new Set(controls)];
  if (widgetToken === null && controlTokens.length === 0) return null;
  return { env: o.env, widgetToken, controlTokens };
}

/**
 * The body of "my card ended": which card (its update token; none: the current one) and whether
 * the user swiped it away. An empty body is the current card, ended.
 */
export function parseCardEnd(body: string): { token: string | null; dismissed: boolean } | null {
  if (body.trim() === '') return { token: null, dismissed: false };
  const o = jsonObject(body);
  if (!o || !onlyKeys(o, ['activityToken', 'dismissed'])) return null;
  const token = orNull(o.activityToken, isToken);
  const dismissed = o.dismissed ?? false;
  if (token === undefined || typeof dismissed !== 'boolean') return null;
  return { token, dismissed };
}

const BEARER = /^Bearer ([A-Za-z0-9_-]{43})$/;

/** The relay token in `Bearer <43 characters of unpadded base64url>`, or null. */
export function parseBearer(h: string | null): Uint8Array | null {
  const m = h === null ? null : BEARER.exec(h);
  if (!m) return null;
  const out = Uint8Array.from(atob(m[1].replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  return out.length === TOKEN_BYTES ? out : null;
}

/** The major version of `major.minor[.patch]`, 0 when unknown. */
export function iosMajor(v: string | null): number {
  return v ? Number.parseInt(v, 10) || 0 : 0;
}
