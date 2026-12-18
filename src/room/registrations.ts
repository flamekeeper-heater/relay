// The phones' HTTP calls: push registrations, "card ended", widget and control tokens, and the
// fetch of the board's last live record. The relay token authenticates each call: the slot is the
// one whose roster hash the token matches. Thus only a phone that the board paired can register,
// and only for itself.

import type { BoardRoom } from '../boardRoom';
import { base64, sha256 } from '../bytes';
import { apnsAvailable, fcmAvailable } from '../env';
import { parseBearer, parseCardEnd, parseRegistration, parseWidgets } from '../push/registry';
import type { Send } from '../push/types';
import { LIVE_EVENT_NAMES } from '../wire';
import { lateEnd } from './pushes';

/** How far ahead of the relay's clock a card's start can be (a phone's clock ahead). */
const CARD_START_AHEAD_S = 300;

/**
 * The hash of the call's relay token when it is in the roster, else null. A room that no board
 * signed in to has no roster, and the relay reads no table for it.
 */
async function rosterHash(room: BoardRoom, request: Request): Promise<Uint8Array | null> {
  const token = parseBearer(request.headers.get('Authorization'));
  if (!token || room.store.meta('last_seen') === null) return null;
  const hash = await sha256(token);
  return room.store.slotOf(hash) === null ? null : hash;
}

/** A phone's `PUT` (replace) or `DELETE` of its push registration or widget tokens, or its "card ended" `POST`. */
export async function registrationCall(room: BoardRoom, request: Request, role: 'push' | 'cardEnd' | 'widgets'): Promise<Response> {
  const allow = role === 'cardEnd' ? ['POST'] : ['PUT', 'DELETE'];
  if (!allow.includes(request.method)) return reply(405, 'Method not allowed', { Allow: allow.join(', ') });
  // The token first: the room reads no body from a stranger. The front checked the body's length.
  const hash = await rosterHash(room, request);
  const body = hash && request.method !== 'DELETE' ? await request.text() : '';
  // From here, nothing awaits until the writes end, so the roster cannot change between the check and the write.
  const slot = hash && room.store.slotOf(hash);
  if (slot === null) {
    room.log('registration refused', { code: 401 });
    await room.scheduleAlarm(); // a room no board signed in to keeps nothing
    return reply(401, 'Unauthorized');
  }
  const nowS = Math.floor(room.clock() / 1000);
  const old = room.store.registration(slot);
  let late: Send | null = null;
  if (role === 'cardEnd') {
    const end = parseCardEnd(body);
    if (!end) return reply(400, 'Bad request');
    // Only the card that ended (when the phone names it): the phone can have a newer card registered.
    const card = old?.activity_token;
    const run = room.store.meta('live_run');
    if (card && (end.token === null || end.token === card)) {
      room.store.forgetToken(slot, 'activity', card);
      // A card that the user swiped away gets no push-to-start again in this run. A card that iOS
      // ended (at 8 hours, without a renewal) gets one: the phone has no card for the rest of the run.
      if (run !== null) room.store.setNoStart(slot, end.dismissed ? run : null);
    }
    room.log('card ended', { slot, dismissed: end.dismissed });
  } else if (role === 'widgets' && request.method === 'DELETE') {
    room.store.deleteWidgetTokens(slot);
    room.log('widget tokens removed', { slot });
  } else if (role === 'widgets') {
    const w = parseWidgets(body);
    if (!w) return reply(400, 'Bad registration');
    if (!apnsAvailable(room.vars)) return reply(501, 'push not available');
    room.store.putWidgetTokens(slot, w);
    room.log('widget tokens set', { slot, widget: w.widgetToken !== null, controls: w.controlTokens.length });
  } else if (request.method === 'DELETE') {
    room.store.deleteRegistration(slot);
    room.log('registration removed', { slot });
  } else {
    const r = parseRegistration(body);
    if (!r || (r.activityStartedAt !== null && r.activityStartedAt > nowS + CARD_START_AHEAD_S)) return reply(400, 'Bad registration');
    if (!(r.fcm ? fcmAvailable(room.vars) : apnsAvailable(room.vars))) return reply(501, 'push not available');
    room.store.putRegistration(slot, r);
    room.log('registration set', { slot });
    if (r.activityToken && r.activityToken !== old?.activity_token) late = lateEnd(room, slot);
  }
  if (late) await room.deliver('late end', [late]);
  // While the board is away, a changed offline delay, card or widget token moves the room's deadlines.
  if (!room.board()) await room.scheduleAlarm();
  return new Response(null, { status: 204 });
}

/**
 * A phone's `GET` of the board's last live record, for its widgets. Only an iPhone with widget or
 * control tokens (its live card and widgets switch is on) or an Android phone with an FCM
 * registration gets it. Other phones get 204, and all phones get 204 before the first LIVE.
 */
export async function liveCall(room: BoardRoom, request: Request): Promise<Response> {
  if (request.method !== 'GET') return reply(405, 'Method not allowed', { Allow: 'GET' });
  const hash = await rosterHash(room, request);
  const slot = hash && room.store.slotOf(hash);
  if (slot === null) {
    room.log('live refused', { code: 401 });
    await room.scheduleAlarm(); // a room no board signed in to keeps nothing
    return reply(401, 'Unauthorized');
  }
  const noStore = { 'Cache-Control': 'no-store' };
  const last = room.store.liveLast();
  const record = room.store.record();
  const on = room.store.widgetTokens().some((t) => t.slot === slot) || room.store.registration(slot)?.fcm != null;
  if (!last || !record || !on) return new Response(null, { status: 204, headers: noStore });
  const body = {
    record: base64(record),
    event: LIVE_EVENT_NAMES[last.event],
    receivedAt: last.at,
    online: room.board() !== null,
    lastSeen: room.store.meta('last_seen'),
  };
  return Response.json(body, { headers: noStore });
}

/** A plain-text HTTP answer. */
function reply(status: number, text: string, headers: Record<string, string> = {}): Response {
  return new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers } });
}
