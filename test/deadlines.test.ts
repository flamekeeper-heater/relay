import { describe, expect, it } from 'vitest';
import { type RoomState, deadlines } from '../src/deadlines';

const S = 1_900_000_000;
const DAY_MS = 24 * 3600 * 1000;
const base: RoomState = {
  pending: [],
  boardHeard: null,
  phonesHeard: [],
  lastSeen: S,
  widgetsDue: null,
  offlineAfter: [],
  lostStage: 0,
  cards: false,
  widgets: false,
  record: false,
  recordRead: false,
  liveEndUntil: null,
  forgetMs: 400 * DAY_MS,
};

describe('deadlines', () => {
  it('a board in has its keepalive deadline only; a board away its offline push, lost contact, record and forget deadlines', () => {
    expect(deadlines({ ...base, boardHeard: S * 1000, offlineAfter: [30], cards: true, record: true })).toEqual([{ kind: 'boardSilent', atMs: S * 1000 + 120_000 }]);
    expect(deadlines({ ...base, offlineAfter: [30], cards: true, record: true, recordRead: true, lostStage: 1 })).toEqual([
      { kind: 'forget', atMs: S * 1000 + 400 * DAY_MS },
      { kind: 'recordForget', atMs: S * 1000 + 90 * DAY_MS },
      { kind: 'offline', atMs: S * 1000 + 30 * 60_000 },
      { kind: 'lost', atMs: (S + 3600) * 1000 },
    ]);
  });

  it('a record that no phone reads ends with its run; one that a phone reads stays', () => {
    const ended = { ...base, boardHeard: S * 1000, record: true, liveEndUntil: S + 300 };
    expect(deadlines(ended)).toContainEqual({ kind: 'recordEnd', atMs: (S + 300) * 1000 });
    expect(deadlines({ ...ended, recordRead: true }).map((d) => d.kind)).toEqual(['boardSilent']);
  });

  it('a room with nothing kept and no socket waiting has no deadline', () => {
    expect(deadlines({ ...base, lastSeen: null })).toEqual([]);
  });
});
