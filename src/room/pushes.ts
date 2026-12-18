// The board's pushes: a PUSH (alerts to iPhones and Android phones), a LIVE (live cards), and the
// widget and control pushes that follow the board's state.

import type { BoardRoom } from '../boardRoom';
import { type AlertMessage, apnsForBlob } from '../push/apnsMessage';
import { type FcmMessage, fcmForBlob } from '../push/fcm';
import { endDismissalS, lateEndRequest, liveRequests } from '../push/live';
import type { Registration, Send } from '../push/types';
import { WIDGETS_GAP_S, widgetRequests } from '../push/widgets';
import { LIVE_EVENT_NAMES, LiveEvent, decodeLive, decodePush } from '../wire';

/** The class of a PUSH that is never limited (a CO alarm). */
const ALARM_CLASS = 3;
/** How long APNs and FCM keep a push for a phone that is off: a phone off overnight still gets it. */
export const PUSH_EXPIRY_S = 86_400;

/**
 * A PUSH from the board: one item per blob whose slot registered a device or FCM token. The relay
 * ignores a malformed PUSH (the board stays). It drops a PUSH over the rate, unless it is an alarm.
 */
export async function boardPush(room: BoardRoom, m: Uint8Array): Promise<void> {
  const p = decodePush(m);
  if (!p) {
    room.log('push malformed', {}, true);
    return;
  }
  if (p.cls !== ALARM_CLASS && !(await room.vars.PUSH_RATE.limit({ key: room.id })).success) {
    room.log('push over the rate', {}, true);
    return;
  }
  const critical = room.vars.CRITICAL_ALERTS === '1';
  const sends = room.store
    .registrations()
    .filter((r) => (r.device || r.fcm) && p.blobs.has(r.slot))
    .map((r) => {
      const blob = p.blobs.get(r.slot)!;
      return r.fcm ? fcmAlert(r, fcmForBlob(p.cls, room.id, blob)) : alert(room, r, apnsForBlob(p.cls, room.id, blob, critical));
    });
  await room.deliver('push', sends);
}

/** The alert for one phone's device token, kept by APNs for 24 h. */
export function alert(room: BoardRoom, r: Registration, message: AlertMessage, collapseId?: string): Send {
  const expiration = Math.floor(room.clock() / 1000) + PUSH_EXPIRY_S;
  const item = { env: r.env, token: r.device!, pushType: 'alert' as const, expiration, collapseId, ...message };
  return { slot: r.slot, kind: 'device', event: 'alert', item };
}

/** The same for an Android phone's FCM token. */
export function fcmAlert(r: Registration, message: FcmMessage, collapseKey?: string): Send {
  const item = { service: 'fcm' as const, token: r.fcm!, ttlS: PUSH_EXPIRY_S, collapseKey, ...message };
  return { slot: r.slot, kind: 'fcm', event: 'alert', item };
}

/**
 * A LIVE from the board: for each phone it is for, an update to its card, a push-to-start or the
 * card's end (`liveRequests`). The relay keeps the record for lost contact, a late end and widgets.
 * The log has a line for a run's start and end, and for an update only when a send failed.
 */
export async function boardLive(room: BoardRoom, m: Uint8Array): Promise<void> {
  const l = decodeLive(m);
  if (!l) {
    room.log('live malformed', {}, true);
    return;
  }
  const nowS = Math.floor(room.clock() / 1000);
  const ended = l.event === LiveEvent.end;
  // When a card's token comes after its run ended, the relay ends the card then (`lateEnd`).
  room.store.setMeta('live_run', ended ? null : l.run);
  room.store.setMeta('live_ended', ended ? nowS : null);
  room.store.setMeta('live_end_until', ended ? nowS + endDismissalS(l) : null);
  room.store.setRecord(l.record, { event: l.event, at: nowS });
  const rows = room.store.registrations();
  const sends = liveRequests(l, rows, room.id, nowS);
  // A push-to-start is marked before it goes: the next LIVE can come while the sender still works on
  // this one, and must not start a second card. A start that does not go is unmarked.
  const starts = sends.flatMap((s, i) => (s.after === 'started' ? [{ i, slot: s.slot, before: rows.find((r) => r.slot === s.slot)?.no_start_run ?? null }] : []));
  for (const { slot } of starts) room.store.setNoStart(slot, l.run);
  const what = `live ${LIVE_EVENT_NAMES[l.event]}`;
  const outcomes = await room.deliver(what, sends, {}, l.event === LiveEvent.update ? 'failures' : 'always');
  for (const { i, slot, before } of starts) if (outcomes[i] !== 'sent') room.store.setNoStart(slot, before);
  const next = sends.flatMap((s, i) => (s.next && outcomes[i] === 'sent' ? [s.next] : []));
  if (next.length > 0) await room.deliver(`${what}, old cards`, next);
  // Widgets: a run's start and end immediately, an important update at a limited rate; never the heartbeat.
  if (l.event !== LiveEvent.update || l.important) await nudgeWidgets(room, nowS, l.event !== LiveEvent.update);
}

/**
 * Tells the phones' widgets and controls that the board's state changed. It sends immediately when
 * `now` (a run's start or end) or 5 minutes after the last time. Before that, the alarm holds it.
 */
export async function nudgeWidgets(room: BoardRoom, nowS: number, now: boolean): Promise<void> {
  const sent = room.store.meta('widgets_sent');
  if (now || sent === null || nowS >= sent + WIDGETS_GAP_S) {
    await sendWidgets(room, nowS);
  } else if (room.store.meta('widgets_due') === null) {
    room.store.setMeta('widgets_due', sent + WIDGETS_GAP_S);
    await room.scheduleAlarm();
  }
}

/** The widget and control pushes, to every phone with such tokens (its widgets switch is on). */
export async function sendWidgets(room: BoardRoom, nowS: number): Promise<void> {
  room.store.setMeta('widgets_due', null);
  const sends = widgetRequests(room.store.widgetTokens(), room.id, nowS);
  if (sends.length === 0) return;
  room.store.setMeta('widgets_sent', nowS);
  await room.deliver('widgets', sends);
}

/**
 * A card token that the phone registered after its run ended (a late push-to-start, or a run that
 * ended within seconds). The relay sends the end to it immediately, with the run's last record.
 */
export function lateEnd(room: BoardRoom, slot: number): Send | null {
  const ended = room.store.meta('live_ended');
  const r = room.store.registration(slot);
  const record = room.store.record();
  if (ended === null || !r || !record || r.activity_started === null || r.activity_started >= ended) return null;
  return lateEndRequest(r, record, Math.floor(room.clock() / 1000), room.store.meta('live_end_until') ?? ended);
}
