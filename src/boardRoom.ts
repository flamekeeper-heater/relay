// One Durable Object per board id: the board's socket, its phones' sockets, and what the board's
// pushes need (`Store`). The work is in room/: sockets.ts (the board's sign-in, the phones, the
// frames), registrations.ts (the phones' HTTP calls), pushes.ts (PUSH, LIVE and widgets) and
// absence.ts (the offline push and lost contact). This file holds what they share: the sockets, the
// deadlines, the push delivery and the log.
//
// Sockets use the Hibernation API, so the object can lose its memory between two messages. The
// data that routing needs is in each socket's attachment and in storage, never in fields.

import { DurableObject } from 'cloudflare:workers';
import { type RoomState, deadlines } from './deadlines';
import { type Env, eventLogs, forgetMs, pushAvailable } from './env';
import { type PushItem, type PushOutcome, type PushSend, type Send, isFcm } from './push/types';
import { lostContact, offlineWaiting, offlinePushes } from './room/absence';
import { sendWidgets } from './room/pushes';
import { liveCall, registrationCall } from './room/registrations';
import {
  type AppSocket,
  type BoardSocket,
  admit,
  attach,
  attachment,
  boardMessage,
  boardSilent,
  closeSilentPhones,
  closeSocket,
  closeUnauthenticated,
  send,
  socketGone,
  sweepDeadBoard,
} from './room/sockets';
import { Store } from './store';
import { CHALLENGE_BYTES, Close, MAX_MESSAGE, PING, PONG, SUBPROTOCOL, encodeChallenge, encodeClose, parsePath } from './wire';
import { toHex } from './bytes';

/** A phone's longest message, so that the board gets at most MAX_MESSAGE with the channel byte. */
const APP_MESSAGE_MAX = MAX_MESSAGE - 1;

export class BoardRoom extends DurableObject<Env> {
  /** Milliseconds since the epoch; tests replace it. */
  clock: () => number = () => Date.now();
  /** When the relay last answered this socket's keepalive (ms), or null; tests replace it. */
  pingAt: (ws: WebSocket) => number | null = (ws) => this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? null;
  /** Gives push items to the one push sender object; tests replace it. */
  pushSender: PushSend = async (items) => {
    if (!pushAvailable(this.env)) return items.map((): PushOutcome => 'failed');
    return this.env.PUSH.getByName('push').send(items);
  };
  readonly store: Store;
  /** The board id. */
  readonly id: string;
  /** The object's state and bindings, for the room/ modules. */
  readonly durable: DurableObjectState;
  readonly vars: Env;
  /** Channel-0 messages per board socket in the current minute (the flood guard). A flood keeps the object awake, so the count holds. */
  readonly flood = new Map<WebSocket, { startMs: number; n: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.durable = ctx;
    this.vars = env;
    this.store = new Store(ctx.storage);
    this.id = ctx.id.name ?? '';
    // The runtime answers the keepalive and does not wake the object; `pingAt` tells when.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    void ctx.blockConcurrencyWhile(() => this.resetOutdated());
  }

  /**
   * Empties a room whose tables have another layout, and closes its sockets: the board signs in
   * again and sends its roster, and the phones connect and register again.
   */
  private async resetOutdated(): Promise<void> {
    if (!this.store.outdated()) return;
    await this.store.wipe();
    for (const ws of this.ctx.getWebSockets()) {
      const a = attachment(ws);
      if (a.role === 'board') {
        attach(ws, { ...a, authedAt: null });
        closeSocket(ws, Close.relayUpdated, 'relay updated');
      } else {
        closeSocket(ws, Close.restarted, 'restarted');
      }
    }
    this.log('storage reset');
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = parsePath(url.pathname);
    if (!path) return new Response('Not found', { status: 404 });
    sweepDeadBoard(this);
    if (path.role === 'live') return liveCall(this, request);
    if (path.role === 'push' || path.role === 'cardEnd' || path.role === 'widgets') return registrationCall(this, request, path.role);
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
    sweepDeadBoard(this);
    const a = attachment(ws);
    const tooBig = typeof message !== 'string' && message.byteLength > (a.role === 'app' ? APP_MESSAGE_MAX : MAX_MESSAGE);
    if (typeof message === 'string' || tooBig) {
      const code = tooBig ? Close.tooBig : Close.unsupported;
      if (a.role === 'app') this.closePhone(ws, a, code);
      else this.closeBoard(ws, code, '');
      return;
    }
    const m = new Uint8Array(message);
    if (a.role === 'board') await boardMessage(this, ws, a, m);
    else if (a.slot === null) await admit(this, ws, a, m);
    else if (a.channel !== null) this.forward(a.channel, m);
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    await socketGone(this, ws, code);
    // Answer the peer's close so its side completes.
    closeSocket(ws, code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await socketGone(this, ws, 'error');
  }

  async alarm(): Promise<void> {
    sweepDeadBoard(this);
    const now = this.clock();
    const nowS = Math.floor(now / 1000);
    const due = new Set(deadlines(this.state()).flatMap((d) => (d.atMs <= now ? [d.kind] : [])));
    if (due.has('signIn')) closeUnauthenticated(this, now);
    const board = this.board();
    if (board && due.has('boardSilent')) boardSilent(this, board);
    // While the board is in, last seen follows its keepalive. If its socket disappears unseen, last seen is minutes old at most.
    else if (board) this.store.setMeta('last_seen', Math.floor(this.heard(board) / 1000));
    if (due.has('phoneSilent')) closeSilentPhones(this, now);
    if (due.has('widgets')) await sendWidgets(this, nowS);
    const seen = this.store.meta('last_seen');
    // A phone can hold a channel with no board in. Then the board left and its close did not reach the room.
    if (!this.board()) this.closePhones(Close.offline, `offline ${seen ?? nowS}`);
    if (due.has('forget')) {
      await this.store.wipe();
      this.log('forgotten');
      return;
    }
    if (due.has('recordEnd') || due.has('recordForget')) {
      this.store.forgetRecord();
      this.log('record forgotten');
    }
    if (seen !== null && !this.board()) {
      if (due.has('offline')) await offlinePushes(this, now, seen);
      // The board can sign in while the relay sends the offline pushes.
      if (due.has('lost') && !this.board()) await lostContact(this, now, seen);
    }
    await this.scheduleAlarm();
  }

  /** What the deadlines depend on. A room with no last seen (no board signed in) keeps nothing, and the relay reads no table. */
  private state(): RoomState {
    const pending: number[] = [];
    const phonesHeard: number[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const a = attachment(ws);
      if (a.role === 'board' ? a.authedAt === null && a.replacedAt === undefined : a.slot === null) pending.push(a.since);
      if (a.role === 'app' && a.channel !== null) phonesHeard.push(Math.max(a.since, this.pingAt(ws) ?? 0));
    }
    const board = this.board();
    const lastSeen = this.store.meta('last_seen');
    const kept = lastSeen !== null;
    const rows = kept ? this.store.registrations() : [];
    const cards = rows.some((r) => r.activity_token);
    const widgets = kept && this.store.widgetTokens().length > 0;
    return {
      pending,
      boardHeard: board ? this.heard(board) : null,
      phonesHeard,
      lastSeen,
      widgetsDue: this.store.meta('widgets_due'),
      offlineAfter: board ? [] : offlineWaiting(rows).map((r) => r.offline_after),
      lostStage: this.store.meta('lost_stage') ?? 0,
      cards,
      widgets,
      record: this.store.record() !== null,
      recordRead: cards || widgets || rows.some((r) => r.fcm),
      liveEndUntil: this.store.meta('live_end_until'),
      forgetMs: forgetMs(this.env),
    };
  }

  /**
   * Sets the alarm to the earliest deadline. A room with no deadline (no board signed in to it, and
   * no socket waits for its sign-in) keeps nothing.
   */
  async scheduleAlarm(): Promise<void> {
    const next = Math.min(...deadlines(this.state()).map((d) => d.atMs));
    if (next === Infinity) await this.store.wipe();
    else if ((await this.ctx.storage.getAlarm()) !== next) await this.ctx.storage.setAlarm(next);
  }

  // The sockets.

  /** The signed-in board socket, if any. */
  board(): WebSocket | null {
    return this.ctx.getWebSockets('board').find((ws) => ws.readyState === WebSocket.OPEN && (attachment(ws) as BoardSocket).authedAt !== null) ?? null;
  }

  /** When the board was last heard: its sign-in, or its last keepalive (ms). */
  heard(board: WebSocket): number {
    return Math.max((attachment(board) as BoardSocket).authedAt ?? 0, this.pingAt(board) ?? 0);
  }

  /** Channel → the phone socket that holds it. */
  channels(): Map<number, WebSocket> {
    const channels = new Map<number, WebSocket>();
    for (const ws of this.ctx.getWebSockets('app')) {
      const a = attachment(ws) as AppSocket;
      if (a.channel !== null && ws.readyState === WebSocket.OPEN) channels.set(a.channel, ws);
    }
    return channels;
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

  /** Frees a phone's channel and closes it. The relay tells the board that the channel ended, unless the board asked. */
  closePhone(ws: WebSocket, a: AppSocket, code: number, reason = '', tellBoard = true): void {
    const board = this.board();
    if (a.channel !== null) {
      if (tellBoard && board) send(board, encodeClose(a.channel, code));
      attach(ws, { ...a, channel: null });
    }
    closeSocket(ws, code, reason);
  }

  /** Closes every admitted phone, without telling the board (it is gone, new or leaving). */
  closePhones(code: number, reason: string): void {
    for (const app of this.channels().values()) this.closePhone(app, attachment(app) as AppSocket, code, reason, false);
  }

  /** Closes the board's socket for a bad message, and says so in the log. */
  closeBoard(ws: WebSocket, code: number, reason: string): void {
    this.log('board closed', { code, ...(reason ? { reason } : {}) }, true);
    closeSocket(ws, code, reason);
  }

  // Pushes.

  /**
   * Gives the items to the push sender, then records the answers. The relay forgets a token that
   * APNs or FCM calls gone, and a card that ended. The log names the event, token kind, environment
   * and outcome of each send, and nothing more: always (`log` 'always'), or only when a send is not
   * sent ('failures').
   */
  async deliver(what: string, sends: Send[], more: Record<string, unknown> = {}, log: 'always' | 'failures' = 'always'): Promise<PushOutcome[]> {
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
      if (again[k] === 'sent') this.store.setTokenEnv(sends[i].slot, sends[i].kind, flipped[k].token, flipped[k].env);
    });
    sends.forEach((s, i) => {
      const o = outcomes[i] ?? 'failed';
      // Only the token that was refused or the card that ended: the phone can have registered a new one.
      if (o === 'gone' || (o === 'sent' && s.after === 'forgetCard')) this.store.forgetToken(s.slot, s.kind, s.item.token);
    });
    const failed = outcomes.some((o) => o !== 'sent');
    if (log === 'always' || failed) {
      this.log(what, { ...more, sends: sends.map((s, i) => ({ push: s.event, to: s.kind, env: isFcm(s.item) ? 'fcm' : s.item.env, outcome: outcomes[i] ?? 'failed' })) }, failed);
    }
    return outcomes;
  }

  /** Gives the items to the push sender. Each outcome is 'failed' if the relay cannot reach the sender. */
  private async send(items: PushItem[]): Promise<PushOutcome[]> {
    if (items.length === 0) return [];
    try {
      return await this.pushSender(items);
    } catch (e) {
      this.log('sender failed', { error: e instanceof Error ? e.name : 'unknown' }, true);
      return items.map(() => 'failed');
    }
  }

  /**
   * Logs carry the board id, events, close codes, slots and counts; never frames, tokens or
   * addresses. With `EVENT_LOGS` "0", only errors.
   */
  log(event: string, more: Record<string, unknown> = {}, error = false): void {
    if (error || eventLogs(this.env)) console.log({ board: this.id, event, ...more });
  }
}
