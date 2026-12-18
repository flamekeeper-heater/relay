// The board is away: the phones' offline push, and lost contact for live cards and widgets.

import type { BoardRoom } from '../boardRoom';
import { LOST_END_S, LOST_UPDATE_S } from '../deadlines';
import { apnsForOffline } from '../push/apnsMessage';
import { fcmForOffline } from '../push/fcm';
import { lostContactRequests } from '../push/live';
import type { Registration } from '../push/types';
import { alert, fcmAlert, nudgeWidgets } from './pushes';

/**
 * Sends the offline push to each phone whose delay passed since the relay last saw the board
 * (`t` = last seen). Once per absence.
 */
export async function offlinePushes(room: BoardRoom, now: number, seen: number): Promise<void> {
  const due = offlineWaiting(room.store.registrations()).filter((r) => now >= seen * 1000 + r.offline_after * 60_000);
  if (due.length === 0) return;
  // The mark comes before the send, so the alarm does not come back for them in this absence.
  room.store.setOfflineSent(due.map((r) => r.slot), true);
  const collapse = `${room.id}-offline`;
  const sends = due.map((r) => (r.fcm ? fcmAlert(r, fcmForOffline(room.id, seen), collapse) : alert(room, r, apnsForOffline(room.id, seen), collapse)));
  await room.deliver('offline push', sends);
}

/** The registrations still waiting for an offline push in this absence. */
export function offlineWaiting(rows: Registration[]): Registration[] {
  return rows.filter((r) => (r.device || r.fcm) && r.offline_after > 0 && !r.offline_sent);
}

/**
 * Phones have the board's live cards or widgets. When the cards go grey (`LOST_UPDATE_S`), the relay
 * sends an update that tells since when (`relay.lostAt` = last seen) and a widget push. At 60
 * minutes, it sends the cards' end. Each goes once per absence.
 */
export async function lostContact(room: BoardRoom, now: number, seen: number): Promise<void> {
  const stage = room.store.meta('lost_stage') ?? 0;
  const rows = room.store.registrations();
  const record = room.store.record();
  const cards = rows.some((r) => r.activity_token);
  if (!record) return;
  const nowS = Math.floor(now / 1000);
  if (stage < 2 && nowS >= seen + LOST_END_S) {
    room.store.setMeta('lost_stage', 2);
    // If the board comes back later in the same run, it can start these phones' cards again.
    room.store.allowStartOfCards();
    if (cards) await room.deliver('lost contact end', lostContactRequests(rows, record, seen, nowS, true));
    if (stage < 1) await nudgeWidgets(room, nowS, false);
  } else if (stage < 1 && nowS >= seen + LOST_UPDATE_S) {
    room.store.setMeta('lost_stage', 1);
    if (cards) await room.deliver('lost contact', lostContactRequests(rows, record, seen, nowS, false));
    await nudgeWidgets(room, nowS, false);
  }
}
