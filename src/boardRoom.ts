// One Durable Object per board id: the board's socket, its phones' sockets, and what the board's
// pushes need (`Store`).
//
// Sockets use the Hibernation API, so the object can lose its memory between two messages. The
// data that routing needs is in each socket's attachment and in storage, never in fields.

import { DurableObject } from 'cloudflare:workers';
import { verifyBoardAuth } from './auth';
import { base64, fromHex, sha256, toHex } from './bytes';
import { type Env, apnsAvailable, fcmAvailable, pushAvailable } from './index';
import { type AlertMessage, apnsForBlob, apnsForOffline } from './push/apnsMessage';
import { type FcmMessage, fcmForBlob, fcmForOffline } from './push/fcm';
import { LOST_END_S, LOST_UPDATE_S, endDismissalS, lateEndRequest, liveRequests, lostContactRequests } from './push/live';
import { REGISTRATION_MAX, parseBearer, parseCardEnd, parseRegistration, parseWidgets } from './push/registry';
import { type ApnsOutcome, type PushItem, type PushSend, type Registration, type Send, type TokenKind, isFcm } from './push/types';
import { WIDGETS_GAP_S, widgetRequests } from './push/widgets';
import { Store } from './store';
import {
  CHALLENGE_BYTES,
  Close,
  LIVE_EVENT_NAMES,
  LiveEvent,
  MAX_MESSAGE,
  Op,
  PING,
  PONG,
  SUBPROTOCOL,
  TOKEN_BYTES,
  decodeAuth,
  decodeClose,
  decodeLive,
  decodePush,
  decodeRoster,
  encodeChallenge,
  encodeClose,
  encodeOpen,
  parsePath,
} from './wire';

interface BoardSocket {
  role: 'board';
  /** The board id and the host as the board dialled them (for AUTH). */
  id: string;
  host: string;
  /** This connection's challenge, hex. */
  challenge: string;
  /** When the socket was accepted (ms, by `clock`). */
  since: number;
  /** When its AUTH passed the check (ms). Null before that, and null again when the relay releases it. */
  authedAt: number | null;
  /** When a newer board socket replaced this one (ms), so that the log shows the end of this one. */
  replacedAt?: number;
}

interface AppSocket {
  role: 'app';
  since: number;
  /** The roster slot its token matched; null until it sent one. */
  slot: number | null;
  /** Its channel to the board (1-3). Null until admission, and null again when the relay releases it. */
  channel: number | null;
}

type Attachment = BoardSocket | AppSocket;

/** How long a socket has to authenticate (a board's AUTH, a phone's token). */
const SIGN_IN_MS = 10_000;
/** A board sends the keepalive every 45 s. With no keepalive for this long, the relay takes it as gone. */
export const SILENT_MS = 120_000;
/** The relay forgets a board that it does not see for this long, and all that it stores for it. */
const FORGET_MS = 90 * 24 * 3600 * 1000;
const CHANNELS = [1, 2, 3];
/** A phone's longest message, so that the board gets at most MAX_MESSAGE with the channel byte. */
const APP_MESSAGE_MAX = MAX_MESSAGE - 1;
/** The class of a PUSH that is never limited (a CO alarm). */
const ALARM_CLASS = 3;
/** How long APNs keeps a push for a phone that is off: a phone off overnight still gets it. */
const PUSH_EXPIRY_S = 86_400;

export class BoardRoom extends DurableObject<Env> {
  /** Milliseconds since the epoch; tests replace it. */
  clock: () => number = () => Date.now();
  /** When the relay last answered this socket's keepalive (ms), or null; tests replace it. */
  pingAt: (ws: WebSocket) => number | null = (ws) => this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? null;
  /** Gives APNs items to Apple through the one APNs sender object; tests replace it. */
  pushSender: PushSend = async (items) => {
    if (!pushAvailable(this.env)) return items.map((): ApnsOutcome => 'failed');
    return this.env.PUSH.getByName('apns').send(items);
  };
  private readonly store: Store;
  private readonly id: string;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new Store(ctx.storage);
    this.id = ctx.id.name ?? '';
    // The runtime answers the keepalive and does not wake the object; `pingAt` tells when.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = parsePath(url.pathname);
    if (!path) return new Response('Not found', { status: 404 });
    this.sweepDeadBoard();
    if (path.role === 'live') return this.liveCall(request);
    if (path.role === 'push' || path.role === 'cardEnd' || path.role === 'widgets') return this.registrationCall(request, path.role);
    const pair = new WebSocketPair();
    const ws = pair[1];
    this.ctx.acceptWebSocket(ws, [path.role]);
    const since = this.clock();
    if (path.role === 'board') {
      const challenge = crypto.getRandomValues(new Uint8Array(CHALLENGE_BYTES));
      attach(ws, { role: 'board', id: path.id, host: url.host, challenge: toHex(challenge), since, authedAt: null });
      send(ws, encodeChallenge(challenge));
    } else {
      attach(ws, { role: 'app', since, slot: null, channel: null });
    }
    await this.scheduleAlarm();
    return new Response(null, { status: 101, webSocket: pair[0], headers: { 'Sec-WebSocket-Protocol': SUBPROTOCOL } });
  }

  async webSocketMessage(ws: WebSocket, message: ArrayBuffer | string): Promise<void> {
    if (ws.readyState !== WebSocket.OPEN) return; // the relay is already closing it
    this.sweepDeadBoard();
    const a = attachment(ws);
    const tooBig = typeof message !== 'string' && message.byteLength > (a.role === 'app' ? APP_MESSAGE_MAX : MAX_MESSAGE);
    if (typeof message === 'string' || tooBig) {
      const code = tooBig ? Close.tooBig : Close.unsupported;
      if (a.role === 'app') {
        this.closePhone(ws, a, code);
      } else {
        this.log('board closed', { code });
        closeSocket(ws, code);
      }
      return;
    }
    const m = new Uint8Array(message);
    if (a.role === 'board') await this.boardMessage(ws, a, m);
    else if (a.slot === null) await this.admit(ws, a, m);
    else if (a.channel !== null) this.forward(a.channel, m);
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    await this.socketGone(ws, code);
    // Answer the peer's close so its side completes.
    closeSocket(ws, code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.socketGone(ws, 'error');
  }

  async alarm(): Promise<void> {
    this.sweepDeadBoard();
    const now = this.clock();
    for (const ws of this.ctx.getWebSockets()) {
      const a = attachment(ws);
      if (now < a.since + SIGN_IN_MS) continue;
      if (a.role === 'board' && a.authedAt === null) closeSocket(ws, Close.authFailed, 'sign-in failed');
      if (a.role === 'app' && a.slot === null) closeSocket(ws, Close.policy, 'no token');
    }
    const board = this.board();
    if (board && now >= this.heard(board) + SILENT_MS) this.boardSilent(board);
    // While the board is in, last seen follows its keepalive. If its socket disappears unseen, last seen is minutes old at most.
    else if (board) this.store.setMeta('last_seen', Math.floor(this.heard(board) / 1000));
    const due = this.store.meta('widgets_due');
    if (due !== null && now >= due * 1000) await this.sendWidgets(Math.floor(now / 1000));
    const seen = this.store.meta('last_seen');
    // A phone can hold a channel with no board in. Then the board left and its close did not reach the room.
    if (!this.board()) this.closePhones(Close.offline, `offline ${seen ?? Math.floor(now / 1000)}`);
    if (seen !== null && !this.board()) {
      if (now >= seen * 1000 + FORGET_MS) {
        await this.store.wipe();
        this.log('forgotten');
        return;
      }
      await this.offlinePushes(now, seen);
      // The board can sign in while the relay sends the offline pushes.
      if (!this.board()) await this.lostContact(now, seen);
    }
    await this.scheduleAlarm();
  }

  // The board.

  private async boardMessage(ws: WebSocket, a: BoardSocket, m: Uint8Array): Promise<void> {
    if (a.authedAt === null) {
      await this.signIn(ws, a, m);
      return;
    }
    if (m[0] !== 0) {
      // An app frame for channel m[0]. The relay drops it when no phone holds that channel.
      const app = this.channels().get(m[0]);
      if (app) send(app, m.subarray(1));
      return;
    }
    switch (m[1]) {
      case Op.roster: {
        const roster = decodeRoster(m);
        if (roster) this.setRoster(roster);
        else this.closeBoard(ws, Close.policy, 'bad roster');
        break;
      }
      case Op.close: {
        const c = decodeClose(m);
        const app = c && this.channels().get(c.channel);
        if (!c) this.closeBoard(ws, Close.policy, 'bad close');
        else if (app) this.closePhone(app, attachment(app) as AppSocket, passOn(c.code), '', false);
        break;
      }
      case Op.push:
        await this.boardPush(m);
        break;
      case Op.live:
        await this.boardLive(m);
        break;
      // Any other op is ignored.
    }
  }

  private async signIn(ws: WebSocket, a: BoardSocket, m: Uint8Array): Promise<void> {
    const auth = decodeAuth(m);
    // The object handles no other message until the check ends: the board sends ROSTER immediately after AUTH.
    const ok = auth !== null && (await this.ctx.blockConcurrencyWhile(() => verifyBoardAuth(auth, fromHex(a.challenge), a.host, a.id)));
    if (!ok) {
      this.log('board refused', { code: Close.authFailed });
      closeSocket(ws, Close.authFailed, 'sign-in failed');
      return;
    }
    const old = this.board();
    const now = this.clock();
    if (old) {
      attach(old, { ...(attachment(old) as BoardSocket), authedAt: null, replacedAt: now });
      closeSocket(old, Close.replaced, 'replaced');
    }
    // The new socket knows nothing of earlier sessions, so their phones must connect again. This also
    // applies with no old socket, when the old one left the room and its close did not reach it.
    this.closePhones(Close.restarted, 'restarted');
    attach(ws, { ...a, authedAt: now });
    this.store.setMeta('last_seen', Math.floor(now / 1000));
    // The board is back after the relay told the phones of lost contact: their widgets learn this too.
    const wasLost = (this.store.meta('lost_stage') ?? 0) >= 1;
    // A new absence starts clean: the next one says "offline" and "lost contact" again.
    this.store.setMeta('lost_stage', null);
    this.store.setOfflineSent(this.store.registrations().map((r) => r.slot), false);
    await this.scheduleAlarm();
    this.log('board in', old ? { replaced: true } : {});
    if (wasLost) await this.nudgeWidgets(Math.floor(now / 1000), false);
  }

  /** The signed-in board socket, if any. */
  private board(): WebSocket | null {
    return this.ctx.getWebSockets('board').find((ws) => ws.readyState === WebSocket.OPEN && (attachment(ws) as BoardSocket).authedAt !== null) ?? null;
  }

  /** When the board was last heard: its sign-in, or its last keepalive (ms). */
  private heard(board: WebSocket): number {
    return Math.max((attachment(board) as BoardSocket).authedAt ?? 0, this.pingAt(board) ?? 0);
  }

  /** Stores a new roster and closes the phones whose slot left it or changed hash. */
  private setRoster(roster: Map<number, Uint8Array>): void {
    const changed = this.store.setRoster(roster);
    for (const ws of this.ctx.getWebSockets('app')) {
      const a = attachment(ws) as AppSocket;
      if (a.slot !== null && changed.has(a.slot)) this.closePhone(ws, a, Close.notPaired);
    }
  }

  /** The board sent no keepalive for `SILENT_MS`: its connection died without a close. */
  private boardSilent(board: WebSocket): void {
    this.boardGone(board, this.heard(board));
    this.log('board silent');
    closeSocket(board, Close.silent, 'silent');
  }

  /**
   * Handles a signed-in board socket that is not open and whose close never reached the room (its
   * link failed). The board is gone from its last keepalive. This occurs before a deadline or a
   * sign-in uses the board state.
   */
  private sweepDeadBoard(): void {
    for (const ws of this.ctx.getWebSockets('board')) {
      if (ws.readyState === WebSocket.OPEN || (attachment(ws) as BoardSocket).authedAt === null) continue;
      this.boardGone(ws, this.heard(ws));
      this.log('board gone', { code: 'unseen' });
    }
  }

  /** The board left: it was last seen at `seenMs`, and its phones learn that. */
  private boardGone(board: WebSocket, seenMs: number): void {
    attach(board, { ...(attachment(board) as BoardSocket), authedAt: null });
    // A socket from before a deploy can have no sign-in time. Then last seen is the current time, never 0 (0 makes the relay forget the board).
    const seen = Math.floor((seenMs > 0 ? seenMs : this.clock()) / 1000);
    this.store.setMeta('last_seen', seen);
    this.closePhones(Close.offline, `offline ${seen}`);
  }

  /** A socket's close (its peer's code) or error. */
  private async socketGone(ws: WebSocket, code: number | 'error'): Promise<void> {
    const a = attachment(ws);
    if (a.role === 'board' && a.authedAt !== null) {
      this.boardGone(ws, this.clock());
      this.log('board gone', { code });
    } else if (a.role === 'board' && a.replacedAt !== undefined) {
      this.log('replaced board socket ended', { code, afterS: Math.round((this.clock() - a.replacedAt) / 1000) });
    } else if (a.role === 'app' && a.channel !== null) {
      this.closePhone(ws, a, 1000);
    }
    await this.scheduleAlarm();
  }

  // Phones.

  /** A phone's first message is its relay token. The relay checks the token, then the board, then gives a channel. */
  private async admit(ws: WebSocket, a: AppSocket, m: Uint8Array): Promise<void> {
    if (m.length !== TOKEN_BYTES) {
      closeSocket(ws, Close.policy, 'bad token');
      return;
    }
    // The object handles no other message until the phone has a place: its first frame can follow immediately.
    const hash = await this.ctx.blockConcurrencyWhile(() => sha256(m));
    const slot = this.store.slotOf(hash);
    const board = this.board();
    if (slot === null) {
      this.log('app refused', { code: Close.notPaired });
      closeSocket(ws, Close.notPaired);
    } else if (!board) {
      closeSocket(ws, Close.offline, `offline ${this.store.meta('last_seen') ?? 0}`);
    } else {
      // A phone can connect again (for example, from Wi-Fi to cellular) while its old socket is open.
      // It then gets the same channel; the board ends the old session and starts a new one.
      const channels = this.channels();
      const mine = [...channels].find(([, other]) => (attachment(other) as AppSocket).slot === slot);
      if (mine) this.closePhone(mine[1], attachment(mine[1]) as AppSocket, Close.replaced, 'replaced');
      const channel = mine?.[0] ?? CHANNELS.find((c) => !channels.has(c));
      if (channel === undefined) {
        this.log('app refused', { code: Close.full });
        closeSocket(ws, Close.full, 'full');
      } else {
        attach(ws, { ...a, slot, channel });
        send(board, encodeOpen(channel, slot));
      }
    }
    await this.scheduleAlarm();
  }

  /** Sends a frame from an admitted phone to the board, with the phone's channel byte in front. */
  private forward(channel: number, m: Uint8Array): void {
    const board = this.board();
    if (!board) return;
    const out = new Uint8Array(1 + m.length);
    out[0] = channel;
    out.set(m, 1);
    send(board, out);
  }

  /** Channel → the phone socket that holds it. */
  private channels(): Map<number, WebSocket> {
    const channels = new Map<number, WebSocket>();
    for (const ws of this.ctx.getWebSockets('app')) {
      const a = attachment(ws) as AppSocket;
      if (a.channel !== null && ws.readyState === WebSocket.OPEN) channels.set(a.channel, ws);
    }
    return channels;
  }

  /** Frees a phone's channel and closes it. The relay tells the board that the channel ended, unless the board asked. */
  private closePhone(ws: WebSocket, a: AppSocket, code: number, reason = '', tellBoard = true): void {
    const board = this.board();
    if (a.channel !== null) {
      if (tellBoard && board) send(board, encodeClose(a.channel, code));
      attach(ws, { ...a, channel: null });
    }
    closeSocket(ws, code, reason);
  }

  /** Closes the board's socket for a bad message, and says so in the log. */
  private closeBoard(ws: WebSocket, code: number, reason: string): void {
    this.log('board closed', { code, reason });
    closeSocket(ws, code, reason);
  }

  /** Closes every admitted phone, without telling the board (it is gone, or new). */
  private closePhones(code: number, reason: string): void {
    for (const app of this.channels().values()) this.closePhone(app, attachment(app) as AppSocket, code, reason, false);
  }

  // Push registrations.

  /**
   * A phone's `PUT` (replace) or `DELETE` of its push registration, or its "card ended" `POST`.
   * The relay token authenticates the call: the slot is the one whose roster hash the token matches.
   * Thus only a phone that the board paired can register, and only for itself.
   */
  private async registrationCall(request: Request, role: 'push' | 'cardEnd' | 'widgets'): Promise<Response> {
    const allow = role === 'cardEnd' ? ['POST'] : ['PUT', 'DELETE'];
    if (!allow.includes(request.method)) return reply(405, 'Method not allowed', { Allow: allow.join(', ') });
    if (Number(request.headers.get('Content-Length') ?? 0) > REGISTRATION_MAX) return reply(413, 'Too large');
    const body = await request.text();
    if (new TextEncoder().encode(body).length > REGISTRATION_MAX) return reply(413, 'Too large');
    const token = parseBearer(request.headers.get('Authorization'));
    const hash = token && (await sha256(token));

    // From here, nothing awaits until the writes end, so the roster cannot change between the check
    // and the write.
    const slot = hash && this.store.slotOf(hash);
    if (slot === null) {
      this.log('registration refused', { code: 401 });
      await this.scheduleAlarm(); // a room no board signed in to keeps nothing
      return reply(401, 'Unauthorized');
    }
    const old = this.store.registration(slot);
    let late: Send | null = null;
    if (role === 'cardEnd') {
      const end = parseCardEnd(body);
      if (!end) return reply(400, 'Bad request');
      // Only the card that ended (when the phone names it): the phone can have a newer card registered.
      const card = old?.activity_token;
      if (card && (end.token === null || end.token === card)) {
        this.store.forgetToken(slot, 'activity', card);
        // A card that the user swiped away gets no push-to-start again in this run.
        const run = this.store.meta('live_run');
        if (end.dismissed && run !== null) this.store.setNoStart(slot, run);
      }
      this.log('card ended', { slot, dismissed: end.dismissed });
    } else if (role === 'widgets' && request.method === 'DELETE') {
      this.store.deleteWidgetTokens(slot);
      this.log('widget tokens removed', { slot });
    } else if (role === 'widgets') {
      const w = parseWidgets(body);
      if (!w) return reply(400, 'Bad registration');
      if (!apnsAvailable(this.env)) return reply(501, 'push not available');
      this.store.putWidgetTokens(slot, w);
      this.log('widget tokens set', { slot, widget: w.widgetToken !== null, controls: w.controlTokens.length });
    } else if (request.method === 'DELETE') {
      this.store.deleteRegistration(slot);
      this.log('registration removed', { slot });
    } else {
      const r = parseRegistration(body);
      if (!r) return reply(400, 'Bad registration');
      if (!(r.fcm ? fcmAvailable(this.env) : apnsAvailable(this.env))) return reply(501, 'push not available');
      this.store.putRegistration(slot, r);
      this.log('registration set', { slot });
      if (r.activityToken && r.activityToken !== old?.activity_token) late = this.lateEnd(slot);
    }
    if (late) await this.deliver('late end', [late]);
    // While the board is away, a changed offline delay, card or widget token moves the room's deadlines.
    if (!this.board()) await this.scheduleAlarm();
    return new Response(null, { status: 204 });
  }

  /**
   * A phone's `GET` of the board's last live record, for its widgets. Only an iPhone with widget or
   * control tokens (its live card and widgets switch is on) or an Android phone with an FCM
   * registration gets it. Other phones get 204, and all phones get 204 before the first LIVE.
   */
  private async liveCall(request: Request): Promise<Response> {
    if (request.method !== 'GET') return reply(405, 'Method not allowed', { Allow: 'GET' });
    const token = parseBearer(request.headers.get('Authorization'));
    const hash = token && (await sha256(token));
    const slot = hash && this.store.slotOf(hash);
    if (slot === null) {
      this.log('live refused', { code: 401 });
      await this.scheduleAlarm(); // a room no board signed in to keeps nothing
      return reply(401, 'Unauthorized');
    }
    const noStore = { 'Cache-Control': 'no-store' };
    const last = this.store.liveLast();
    const record = this.store.record();
    const on = this.store.widgetTokens().some((t) => t.slot === slot) || this.store.registration(slot)?.fcm != null;
    if (!last || !record || !on) return new Response(null, { status: 204, headers: noStore });
    const body = {
      record: base64(record),
      event: LIVE_EVENT_NAMES[last.event],
      run: last.run,
      receivedAt: last.at,
      online: this.board() !== null,
      lastSeen: this.store.meta('last_seen'),
    };
    return Response.json(body, { headers: noStore });
  }

  // Pushes.

  /**
   * A PUSH from the board: one APNs item per blob whose slot registered a device token. The relay
   * ignores a malformed PUSH (the board stays). It drops a PUSH over the rate, unless it is an alarm.
   */
  private async boardPush(m: Uint8Array): Promise<void> {
    const p = decodePush(m);
    if (!p) {
      this.log('push malformed');
      return;
    }
    if (p.cls !== ALARM_CLASS && !(await this.env.PUSH_RATE.limit({ key: this.id })).success) {
      this.log('push over the rate');
      return;
    }
    const critical = this.env.CRITICAL_ALERTS === '1';
    const sends = this.store
      .registrations()
      .filter((r) => (r.device || r.fcm) && p.blobs.has(r.slot))
      .map((r) => {
        const blob = p.blobs.get(r.slot)!;
        return r.fcm ? this.fcmAlert(r, fcmForBlob(p.cls, this.id, blob)) : this.alert(r, apnsForBlob(p.cls, this.id, blob, critical));
      });
    await this.deliver('push', sends);
  }

  /** The alert for one phone's device token, kept by APNs for 24 h. */
  private alert(r: Registration, message: AlertMessage, collapseId?: string): Send {
    const expiration = Math.floor(this.clock() / 1000) + PUSH_EXPIRY_S;
    const item = { env: r.env, token: r.device!, pushType: 'alert' as const, expiration, collapseId, ...message };
    return { slot: r.slot, kind: 'device', event: 'alert', item };
  }

  /** The same for an Android phone's FCM token. */
  private fcmAlert(r: Registration, message: FcmMessage, collapseKey?: string): Send {
    const item = { service: 'fcm' as const, token: r.fcm!, ttlS: PUSH_EXPIRY_S, collapseKey, ...message };
    return { slot: r.slot, kind: 'fcm', event: 'alert', item };
  }

  /**
   * A LIVE from the board: for each phone it is for, an update to its card, a push-to-start or the
   * card's end (`liveRequests`). The relay keeps the record for lost contact and a late end.
   */
  private async boardLive(m: Uint8Array): Promise<void> {
    const l = decodeLive(m);
    if (!l) {
      this.log('live malformed');
      return;
    }
    const nowS = Math.floor(this.clock() / 1000);
    const ended = l.event === LiveEvent.end;
    // When a card's token comes after its run ended, the relay ends the card then (`lateEnd`).
    this.store.setMeta('live_run', ended ? null : l.run);
    this.store.setMeta('live_ended', ended ? nowS : null);
    this.store.setMeta('live_end_until', ended ? nowS + endDismissalS(l) : null);
    this.store.setRecord(l.record, { event: l.event, run: l.run, at: nowS });
    const sends = liveRequests(l, this.store.registrations(), this.id, nowS);
    const what = `live ${LIVE_EVENT_NAMES[l.event]}`;
    const outcomes = await this.deliver(what, sends, { slots: [0, 1, 2, 3, 4, 5, 6, 7].filter((s) => l.slots & (1 << s)) });
    const next = sends.flatMap((s, i) => (s.next && outcomes[i] === 'sent' ? [s.next] : []));
    if (next.length > 0) await this.deliver(`${what}, old cards`, next);
    // Widgets: a run's start and end immediately, an important update at a limited rate; never the heartbeat.
    if (l.event !== LiveEvent.update || l.important) await this.nudgeWidgets(nowS, l.event !== LiveEvent.update);
  }

  /**
   * Tells the phones' widgets and controls that the board's state changed. It sends immediately when
   * `now` (a run's start or end) or 5 minutes after the last time. Before that, the alarm holds it.
   */
  private async nudgeWidgets(nowS: number, now: boolean): Promise<void> {
    const sent = this.store.meta('widgets_sent');
    if (now || sent === null || nowS >= sent + WIDGETS_GAP_S) {
      await this.sendWidgets(nowS);
    } else if (this.store.meta('widgets_due') === null) {
      this.store.setMeta('widgets_due', sent + WIDGETS_GAP_S);
      await this.scheduleAlarm();
    }
  }

  /** The widget and control pushes, to every phone with such tokens (its widgets switch is on). */
  private async sendWidgets(nowS: number): Promise<void> {
    this.store.setMeta('widgets_due', null);
    const sends = widgetRequests(this.store.widgetTokens(), this.id, nowS);
    if (sends.length === 0) return;
    this.store.setMeta('widgets_sent', nowS);
    await this.deliver('widgets', sends);
  }

  /** Whether a phone has a widget or control token. */
  private widgetsWaiting(): boolean {
    return this.store.widgetTokens().length > 0;
  }

  /**
   * A card token that the phone registered after its run ended (a late push-to-start, or a run that
   * ended within seconds). The relay sends the end to it immediately, with the run's last record.
   */
  private lateEnd(slot: number): Send | null {
    const ended = this.store.meta('live_ended');
    const r = this.store.registration(slot);
    const record = this.store.record();
    if (ended === null || !r || !record || r.activity_started === null || r.activity_started >= ended) return null;
    return lateEndRequest(r, record, Math.floor(this.clock() / 1000), this.store.meta('live_end_until') ?? ended);
  }

  /**
   * The board is still away and phones have its live cards or widgets. At 10 minutes, the relay
   * sends an update that tells since when (`relay.lostAt` = last seen) and a widget push. At 60
   * minutes, it sends the cards' end. Each goes once per absence.
   */
  private async lostContact(now: number, seen: number): Promise<void> {
    const stage = this.store.meta('lost_stage') ?? 0;
    const rows = this.store.registrations();
    const record = this.store.record();
    const cards = rows.some((r) => r.activity_token);
    if (!record || (!cards && !this.widgetsWaiting())) return;
    const nowS = Math.floor(now / 1000);
    if (stage < 2 && nowS >= seen + LOST_END_S) {
      this.store.setMeta('lost_stage', 2);
      // If the board comes back later in the same run, it can start these phones' cards again.
      this.store.allowStartOfCards();
      if (cards) await this.deliver('lost contact end', lostContactRequests(rows, record, seen, nowS, true));
      if (stage < 1) await this.nudgeWidgets(nowS, false);
    } else if (stage < 1 && nowS >= seen + LOST_UPDATE_S) {
      this.store.setMeta('lost_stage', 1);
      if (cards) await this.deliver('lost contact', lostContactRequests(rows, record, seen, nowS, false));
      await this.nudgeWidgets(nowS, false);
    }
  }

  /**
   * The board is still away: sends the offline push to each phone whose delay passed since the
   * relay last saw the board (`t` = last seen). Once per absence.
   */
  private async offlinePushes(now: number, seen: number): Promise<void> {
    const due = this.offlineWaiting().filter((r) => now >= offlineDue(r, seen));
    if (due.length === 0) return;
    // The mark comes before the send, so the alarm does not come back for them in this absence.
    this.store.setOfflineSent(due.map((r) => r.slot), true);
    const collapse = `${this.id}-offline`;
    const sends = due.map((r) => (r.fcm ? this.fcmAlert(r, fcmForOffline(this.id, seen), collapse) : this.alert(r, apnsForOffline(this.id, seen), collapse)));
    await this.deliver('offline push', sends);
  }

  /** The registrations still waiting for an offline push in this absence. */
  private offlineWaiting(): Registration[] {
    return this.store.registrations().filter((r) => (r.device || r.fcm) && r.offline_after > 0 && !r.offline_sent);
  }

  /**
   * Gives the items to the APNs sender, then records the APNs answer. The relay forgets a token
   * that APNs calls gone, and a card that ended. It records a push-to-start that it sent. The log
   * names the event, token kind, environment and outcome of each send, and nothing more.
   */
  private async deliver(what: string, sends: Send[], more: Record<string, unknown> = {}): Promise<ApnsOutcome[]> {
    const outcomes = await this.send(sends.map((s) => s.item));
    // When one environment refuses a start, card, widget or control token, the relay tries the other
    // once. If the other accepts it, the relay records that environment. iOS can give a development
    // build the tokens of a production install.
    const refused = sends.flatMap((s, i) => {
      const item = s.item;
      return outcomes[i] === 'gone' && s.kind !== 'device' && !isFcm(item) ? [{ i, item }] : [];
    });
    const flipped = refused.map(({ item }) => ({ ...item, env: item.env === 'sandbox' ? ('production' as const) : ('sandbox' as const) }));
    const again = await this.send(flipped);
    refused.forEach(({ i }, k) => {
      if (again[k] === 'gone') return;
      sends[i] = { ...sends[i], item: flipped[k] };
      outcomes[i] = again[k];
      if (again[k] === 'sent') this.store.setTokenEnv(sends[i].slot, sends[i].kind as Exclude<TokenKind, 'device' | 'fcm'>, flipped[k].token, flipped[k].env);
    });
    sends.forEach((s, i) => {
      const o = outcomes[i] ?? 'failed';
      // Only the token that APNs refused or the card that ended: the phone can have registered a new one.
      if (o === 'gone' || (o === 'sent' && s.after === 'forgetCard')) this.store.forgetToken(s.slot, s.kind, s.item.token);
      if (o === 'sent' && s.after === 'started' && s.run !== undefined) this.store.setNoStart(s.slot, s.run);
    });
    this.log(what, { ...more, sends: sends.map((s, i) => ({ push: s.event, to: s.kind, env: isFcm(s.item) ? 'fcm' : s.item.env, outcome: outcomes[i] ?? 'failed' })) });
    return outcomes;
  }

  /** Gives the items to the APNs sender. Each outcome is 'failed' if the relay cannot reach the sender. */
  private async send(items: PushItem[]): Promise<ApnsOutcome[]> {
    if (items.length === 0) return [];
    try {
      return await this.pushSender(items);
    } catch (e) {
      this.log('sender failed', { error: e instanceof Error ? e.name : 'unknown' });
      return items.map(() => 'failed');
    }
  }

  /**
   * Sets the alarm to the earliest pending deadline: a sign-in or token timeout, a held widget push,
   * or the board's keepalive. While no board is signed in, also a phone's offline delay, the lost
   * contact of live cards and widgets, and the time to forget the board. A room with no deadline
   * (no board ever signed in to it) keeps nothing.
   */
  private async scheduleAlarm(): Promise<void> {
    let next = Infinity;
    for (const ws of this.ctx.getWebSockets()) {
      const a = attachment(ws);
      const pending = a.role === 'board' ? a.authedAt === null : a.slot === null;
      if (pending && ws.readyState === WebSocket.OPEN) next = Math.min(next, a.since + SIGN_IN_MS);
    }
    const board = this.board();
    const seen = this.store.meta('last_seen');
    const due = this.store.meta('widgets_due');
    if (due !== null) next = Math.min(next, due * 1000);
    if (board) {
      next = Math.min(next, this.heard(board) + SILENT_MS);
    } else if (seen !== null) {
      next = Math.min(next, seen * 1000 + FORGET_MS, ...this.offlineWaiting().map((r) => offlineDue(r, seen)));
      const stage = this.store.meta('lost_stage') ?? 0;
      const cards = this.store.registrations().some((r) => r.activity_token);
      if ((stage < 2 && cards) || (stage < 1 && this.widgetsWaiting())) next = Math.min(next, (seen + (stage < 1 ? LOST_UPDATE_S : LOST_END_S)) * 1000);
    }
    if (next === Infinity) await this.store.wipe();
    else if ((await this.ctx.storage.getAlarm()) !== next) await this.ctx.storage.setAlarm(next);
  }

  /** Logs carry the board id, events, close codes, slots and counts; never frames, tokens or addresses. */
  private log(event: string, more: Record<string, unknown> = {}): void {
    console.log({ board: this.id, event, ...more });
  }
}

/** When a registration's offline push is due (ms), for a board last seen at `seen` (UTC seconds). */
function offlineDue(r: Registration, seen: number): number {
  return seen * 1000 + r.offline_after * 60_000;
}

/** A plain-text HTTP answer. */
function reply(status: number, text: string, headers: Record<string, string> = {}): Response {
  return new Response(text, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...headers } });
}

/** The code a phone sees for the board's CLOSE: 1000, 1008 and 4000-4999 pass, anything else is 1000. */
function passOn(code: number): number {
  return code === 1000 || code === 1008 || (code >= 4000 && code <= 4999) ? code : 1000;
}

function attachment(ws: WebSocket): Attachment {
  return ws.deserializeAttachment() as Attachment;
}

function attach(ws: WebSocket, a: Attachment): void {
  ws.serializeAttachment(a);
}

/** Sends, unless the socket closed in the meantime (a send to a closed socket throws). */
function send(ws: WebSocket, m: Uint8Array): void {
  try {
    ws.send(m);
  } catch {
    // its close event follows
  }
}

/** Closes a socket unless it is already closed. */
function closeSocket(ws: WebSocket, code: number, reason = ''): void {
  try {
    ws.close(code, reason);
  } catch {
    // closed in the meantime
  }
}
