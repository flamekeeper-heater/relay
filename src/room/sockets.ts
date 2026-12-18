// The room's sockets: the board's sign-in and channel-0 messages, its leave, the phones' admission,
// and what happens when a socket goes.

import { authRefusal } from '../auth';
import type { BoardRoom } from '../boardRoom';
import { fromHex, sha256 } from '../bytes';
import { PHONE_SILENT_MS, SIGN_IN_MS } from '../deadlines';
import { Close, Op, READY, TOKEN_BYTES, decodeAuth, decodeClose, decodeRoster, encodeOpen } from '../wire';
import { boardLive, boardPush, nudgeWidgets } from './pushes';

export interface BoardSocket {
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

export interface AppSocket {
  role: 'app';
  since: number;
  /** The roster slot its token matched; null until it sent one. */
  slot: number | null;
  /** Its channel to the board (1-3). Null until admission, and null again when the relay releases it. */
  channel: number | null;
}

type Attachment = BoardSocket | AppSocket;

const CHANNELS = [1, 2, 3];
/** Channel-0 messages that a signed-in board can send in a minute. The board's own pace stays far below (LIVE 12, PUSH 20). */
const FLOOD_PER_MINUTE = 60;

// The board.

export async function boardMessage(room: BoardRoom, ws: WebSocket, a: BoardSocket, m: Uint8Array): Promise<void> {
  if (a.authedAt === null) {
    await signIn(room, ws, a, m);
    return;
  }
  if (m[0] !== 0) {
    // An app frame for channel m[0]. The relay drops it when no phone holds that channel.
    const app = room.channels().get(m[0]);
    if (app) send(app, m.subarray(1));
    return;
  }
  if (flooded(room, ws)) {
    room.closeBoard(ws, Close.policy, 'flood');
    return;
  }
  switch (m[1]) {
    case Op.roster: {
      const roster = decodeRoster(m);
      if (roster) setRoster(room, roster);
      else room.closeBoard(ws, Close.policy, 'bad roster');
      break;
    }
    case Op.close: {
      const c = decodeClose(m);
      const app = c && room.channels().get(c.channel);
      if (!c) room.closeBoard(ws, Close.policy, 'bad close');
      else if (app) room.closePhone(app, attachment(app) as AppSocket, passOn(c.code), '', false);
      break;
    }
    case Op.push:
      await boardPush(room, m);
      break;
    case Op.live:
      await boardLive(room, m);
      break;
    case Op.leave:
      await leave(room, ws, a);
      break;
    // Any other op is ignored.
  }
}

/** Counts a channel-0 message of the board socket in the current minute; true over the limit. */
function flooded(room: BoardRoom, ws: WebSocket): boolean {
  const now = room.clock();
  const f = room.flood.get(ws);
  if (!f || now >= f.startMs + 60_000) {
    room.flood.set(ws, { startMs: now, n: 1 });
    return false;
  }
  f.n++;
  return f.n > FLOOD_PER_MINUTE;
}

async function signIn(room: BoardRoom, ws: WebSocket, a: BoardSocket, m: Uint8Array): Promise<void> {
  const auth = decodeAuth(m);
  // The object handles no other message until the check ends: the board sends ROSTER immediately after AUTH.
  const refused = auth === null ? 'bad AUTH' : await room.durable.blockConcurrencyWhile(() => authRefusal(auth, fromHex(a.challenge), a.host, a.id));
  if (refused) {
    room.log('board refused', { code: Close.authFailed, reason: refused }, true);
    closeSocket(ws, Close.authFailed, refused);
    return;
  }
  const old = room.board();
  const now = room.clock();
  if (old) {
    attach(old, { ...(attachment(old) as BoardSocket), authedAt: null, replacedAt: now });
    closeSocket(old, Close.replaced, 'replaced');
  }
  // The new socket knows nothing of earlier sessions, so their phones must connect again. This also
  // applies with no old socket, when the old one left the room and its close did not reach it.
  room.closePhones(Close.restarted, 'restarted');
  attach(ws, { ...a, authedAt: now });
  room.store.setMeta('last_seen', Math.floor(now / 1000));
  // The board is back after the relay told the phones of lost contact: their widgets learn this too.
  const wasLost = (room.store.meta('lost_stage') ?? 0) >= 1;
  // A new absence starts clean: the next one says "offline" and "lost contact" again.
  room.store.setMeta('lost_stage', null);
  room.store.setOfflineSent(room.store.registrations().map((r) => r.slot), false);
  send(ws, READY);
  await room.scheduleAlarm();
  room.log('board in', old ? { replaced: true } : {});
  if (wasLost) await nudgeWidgets(room, Math.floor(now / 1000), false);
}

/**
 * The board leaves the relay ("Reach from anywhere" off, or a factory reset). The relay closes its
 * phones with 4007, deletes all that it keeps for the board, and closes the board's socket. Nothing
 * of an absence follows: no offline push, no lost contact.
 */
async function leave(room: BoardRoom, ws: WebSocket, a: BoardSocket): Promise<void> {
  room.closePhones(Close.left, 'left');
  attach(ws, { ...a, authedAt: null });
  room.flood.delete(ws);
  closeSocket(ws, 1000, 'left');
  await room.store.wipe();
  room.log('board left');
  await room.scheduleAlarm(); // another socket can still wait for its sign-in
}

/** Stores a new roster and closes the phones whose slot left it or changed hash. */
function setRoster(room: BoardRoom, roster: Map<number, Uint8Array>): void {
  const changed = room.store.setRoster(roster);
  for (const ws of room.durable.getWebSockets('app')) {
    const a = attachment(ws) as AppSocket;
    if (a.slot !== null && changed.has(a.slot)) room.closePhone(ws, a, Close.notPaired);
  }
}

/** The board sent no keepalive for `SILENT_MS`: its connection died without a close. */
export function boardSilent(room: BoardRoom, board: WebSocket): void {
  boardGone(room, board, room.heard(board));
  room.log('board silent');
  closeSocket(board, Close.silent, 'silent');
}

/**
 * Handles a signed-in board socket that is not open and whose close never reached the room (its
 * link failed). The board is gone from its last keepalive. This occurs before a deadline or a
 * sign-in uses the board state.
 */
export function sweepDeadBoard(room: BoardRoom): void {
  for (const ws of room.durable.getWebSockets('board')) {
    if (ws.readyState === WebSocket.OPEN || (attachment(ws) as BoardSocket).authedAt === null) continue;
    boardGone(room, ws, room.heard(ws));
    room.log('board gone', { code: 'unseen' });
  }
}

/** The board left: it was last seen at `seenMs`, and its phones learn that. */
function boardGone(room: BoardRoom, board: WebSocket, seenMs: number): void {
  attach(board, { ...(attachment(board) as BoardSocket), authedAt: null });
  room.flood.delete(board);
  // A socket from before a deploy can have no sign-in time. Then last seen is the current time, never 0 (0 makes the relay forget the board).
  const seen = Math.floor((seenMs > 0 ? seenMs : room.clock()) / 1000);
  room.store.setMeta('last_seen', seen);
  room.closePhones(Close.offline, `offline ${seen}`);
}

/** A socket's close (its peer's code) or error. */
export async function socketGone(room: BoardRoom, ws: WebSocket, code: number | 'error'): Promise<void> {
  const a = attachment(ws);
  if (a.role === 'board' && a.authedAt !== null) {
    boardGone(room, ws, room.clock());
    room.log('board gone', { code });
  } else if (a.role === 'board' && a.replacedAt !== undefined) {
    room.log('replaced board socket ended', { code, afterS: Math.round((room.clock() - a.replacedAt) / 1000) });
  } else if (a.role === 'app' && a.channel !== null) {
    room.closePhone(ws, a, 1000);
  }
  await room.scheduleAlarm();
}

/** Closes the sockets that did not authenticate within `SIGN_IN_MS`. */
export function closeUnauthenticated(room: BoardRoom, now: number): void {
  for (const ws of room.durable.getWebSockets()) {
    const a = attachment(ws);
    if (now < a.since + SIGN_IN_MS) continue;
    if (a.role === 'board' && a.authedAt === null && a.replacedAt === undefined) closeSocket(ws, Close.authFailed, 'no AUTH');
    if (a.role === 'app' && a.slot === null) closeSocket(ws, Close.policy, 'no token');
  }
}

// Phones.

/** A phone's first message is its relay token. The relay checks the token, then the board, then gives a channel. */
export async function admit(room: BoardRoom, ws: WebSocket, a: AppSocket, m: Uint8Array): Promise<void> {
  if (m.length !== TOKEN_BYTES) {
    closeSocket(ws, Close.policy, 'bad token');
    return;
  }
  // The object handles no other message until the phone has a place: its first frame can follow immediately.
  const hash = await room.durable.blockConcurrencyWhile(() => sha256(m));
  // A room that no board signed in to has no roster, and the relay reads no table for it.
  const slot = room.store.meta('last_seen') === null ? null : room.store.slotOf(hash);
  const board = room.board();
  if (slot === null) {
    room.log('app refused', { code: Close.notPaired });
    closeSocket(ws, Close.notPaired);
  } else if (!board) {
    closeSocket(ws, Close.offline, `offline ${room.store.meta('last_seen') ?? 0}`);
  } else {
    // A phone can connect again (for example, from Wi-Fi to cellular) while its old socket is open.
    // It then gets the same channel; the board ends the old session and starts a new one.
    const channels = room.channels();
    const mine = [...channels].find(([, other]) => (attachment(other) as AppSocket).slot === slot);
    if (mine) room.closePhone(mine[1], attachment(mine[1]) as AppSocket, Close.replaced, 'replaced');
    const channel = mine?.[0] ?? CHANNELS.find((c) => !channels.has(c));
    if (channel === undefined) {
      room.log('app refused', { code: Close.full });
      closeSocket(ws, Close.full, 'full');
    } else {
      attach(ws, { ...a, slot, channel });
      send(board, encodeOpen(channel, slot));
    }
  }
  await room.scheduleAlarm();
}

/** Closes the admitted phones that sent no keepalive for `PHONE_SILENT_MS` (their network is gone); the board gets CLOSE. */
export function closeSilentPhones(room: BoardRoom, now: number): void {
  for (const ws of room.channels().values()) {
    const a = attachment(ws) as AppSocket;
    if (now >= Math.max(a.since, room.pingAt(ws) ?? 0) + PHONE_SILENT_MS) room.closePhone(ws, a, Close.silent, 'silent');
  }
}

/** The code a phone sees for the board's CLOSE: 1000, 1008 and 4000-4999 pass, anything else is 1000. */
function passOn(code: number): number {
  return code === 1000 || code === 1008 || (code >= 4000 && code <= 4999) ? code : 1000;
}

export function attachment(ws: WebSocket): Attachment {
  return ws.deserializeAttachment() as Attachment;
}

export function attach(ws: WebSocket, a: Attachment): void {
  ws.serializeAttachment(a);
}

/** Sends, unless the socket closed in the meantime (a send to a closed socket throws). */
export function send(ws: WebSocket, m: Uint8Array): void {
  try {
    ws.send(m);
  } catch {
    // its close event follows
  }
}

/** Closes a socket unless it is already closed. */
export function closeSocket(ws: WebSocket, code: number, reason = ''): void {
  try {
    ws.close(code, reason);
  } catch {
    // closed in the meantime
  }
}
