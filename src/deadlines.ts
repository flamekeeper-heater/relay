// The room's deadlines, from what it holds. One pure function gives them, so that the alarm and its
// schedule follow the same rules: the room sets its alarm to the earliest, and the alarm runs those
// that are due.

/** A board sends the keepalive every 45 s. With no keepalive for this long, the relay takes it as gone. */
export const SILENT_MS = 120_000;
/** A phone sends the keepalive every 45 s too, from its admission. */
export const PHONE_SILENT_MS = 120_000;
/** How long a socket has to authenticate (a board's AUTH, a phone's token). */
export const SIGN_IN_MS = 10_000;
/** How long the relay keeps the last live record after it last saw the board. */
const RECORD_DAYS = 90;
const DAY_MS = 24 * 3600 * 1000;
/** Lost contact: an update to the cards when they go grey (live.ts), then their end (seconds after last seen). */
export const LOST_UPDATE_S = 360;
export const LOST_END_S = 3600;

export type DeadlineKind =
  /** A socket that did not authenticate in time. */
  | 'signIn'
  /** The signed-in board, or an admitted phone, sent no keepalive. */
  | 'boardSilent'
  | 'phoneSilent'
  /** A widget push held back by the rate. */
  | 'widgets'
  /** The last run's record, which no phone reads, after the run's final card. */
  | 'recordEnd'
  /** While the board is away: the record after 90 days, a phone's offline push, lost contact, and the whole room. */
  | 'recordForget'
  | 'offline'
  | 'lost'
  | 'forget';

export interface Deadline {
  kind: DeadlineKind;
  atMs: number;
}

export interface RoomState {
  /** When each open socket that still waits for its AUTH or token was accepted (ms). */
  pending: number[];
  /** When the signed-in board was last heard (ms); null with no board in. */
  boardHeard: number | null;
  /** When each admitted phone was last heard (ms). */
  phonesHeard: number[];
  /** When the relay last saw the board (UTC s); null when the room keeps nothing. */
  lastSeen: number | null;
  /** When a held widget push is due (UTC s). */
  widgetsDue: number | null;
  /** The offline delays (minutes) of the phones still waiting for their offline push in this absence. */
  offlineAfter: number[];
  /** Lost contact in this absence: 0 none yet, 1 the update went, 2 the cards ended. */
  lostStage: number;
  /** A phone has a card; a phone has widget or control tokens. */
  cards: boolean;
  widgets: boolean;
  /** The room has a live record; a phone reads it (a card, widgets, or an Android registration). */
  record: boolean;
  recordRead: boolean;
  /** Until when the last run's final card stays (UTC s); null during a run. */
  liveEndUntil: number | null;
  /** How long the relay keeps a board it does not see (ms). */
  forgetMs: number;
}

export function deadlines(s: RoomState): Deadline[] {
  const out: Deadline[] = [];
  const add = (kind: DeadlineKind, atMs: number) => out.push({ kind, atMs });
  for (const since of s.pending) add('signIn', since + SIGN_IN_MS);
  if (s.boardHeard !== null) add('boardSilent', s.boardHeard + SILENT_MS);
  for (const heard of s.phonesHeard) add('phoneSilent', heard + PHONE_SILENT_MS);
  if (s.widgetsDue !== null) add('widgets', s.widgetsDue * 1000);
  if (s.record && !s.recordRead && s.liveEndUntil !== null) add('recordEnd', s.liveEndUntil * 1000);
  if (s.boardHeard === null && s.lastSeen !== null) {
    const seenMs = s.lastSeen * 1000;
    add('forget', seenMs + s.forgetMs);
    if (s.record) add('recordForget', seenMs + Math.min(RECORD_DAYS * DAY_MS, s.forgetMs));
    for (const after of s.offlineAfter) add('offline', seenMs + after * 60_000);
    if (s.record && ((s.lostStage < 2 && s.cards) || (s.lostStage < 1 && s.widgets))) {
      add('lost', (s.lastSeen + (s.lostStage < 1 ? LOST_UPDATE_S : LOST_END_S)) * 1000);
    }
  }
  return out;
}
