// What a board's room keeps in its storage:
// - the roster (slot → SHA-256 of that phone's relay token);
// - per slot with a push registration, what the relay remembers of it (`slot`), and each token that
//   the phone registered (`token`: device, start, card, FCM, widget and control tokens);
// - a few numbers (when the relay last saw the board, the live cards' run, the widget push rate);
// - the board's last live record with its event and arrival.
// The store makes the tables on first use, after the board's first sign-in. Thus a room that `wipe`
// emptied, or an id that no board signed in to, holds nothing. A room whose tables have another
// layout (`SCHEMA`) is emptied as a whole: the board sends its roster again at its next sign-in, and
// the phones register again.

import type { RegistrationBody, WidgetsBody } from './push/registry';
import type { ApnsEnv, Registration, TokenKind, WidgetToken } from './push/types';

/** The table layout below. Another value in a room's storage means another layout. */
const SCHEMA = 2;

/** The numbers a room keeps, all UTC seconds except `live_run` (the board's run id) and `lost_stage`. */
export type MetaKey =
  /** When the relay last heard the board (correct to about two minutes while it is in); unset until a board first signs in. */
  | 'last_seen'
  /** The run of the board's last LIVE; unset between runs. */
  | 'live_run'
  /** When the last run ended, and until when its final card stays. */
  | 'live_ended'
  | 'live_end_until'
  /** Lost contact in this absence: 1 the relay sent the update, 2 the relay ended the cards. */
  | 'lost_stage'
  /** When the relay sent the last widget push, and when a held one is due (UTC seconds). */
  | 'widgets_sent'
  | 'widgets_due';

/** The board's last LIVE without its record, for `GET /v1/app/<id>/live`. */
export interface LiveLast {
  event: 0 | 1 | 2;
  /** When the relay got it, UTC seconds. */
  at: number;
}

/** The token kinds of a push registration (`PUT /push`); widget and control tokens are apart. */
const PUSH_KINDS = ['device', 'start', 'activity', 'fcm'] as const;
const PUSH_KIND_LIST = `('device', 'start', 'activity', 'fcm')`;

type SlotRow = {
  slot: number;
  env: ApnsEnv;
  offline_after: number;
  offline_sent: number;
  no_start_run: number | null;
};

type TokenRow = {
  slot: number;
  kind: TokenKind;
  token: string;
  /** The APNs environment that takes the token; null for the slot's own. */
  env: ApnsEnv | null;
  /** A card token's card start, UTC seconds. */
  started_at: number | null;
};

export class Store {
  private made = false;

  constructor(private readonly storage: DurableObjectStorage) {}

  private get sql(): SqlStorage {
    if (!this.made) {
      this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS roster (slot INTEGER PRIMARY KEY, hash BLOB NOT NULL)`);
      this.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS slot (slot INTEGER PRIMARY KEY, env TEXT NOT NULL, offline_after INTEGER NOT NULL,
           offline_sent INTEGER NOT NULL DEFAULT 0, no_start_run INTEGER)`,
      );
      this.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS token (slot INTEGER NOT NULL, kind TEXT NOT NULL, token TEXT NOT NULL, env TEXT,
           started_at INTEGER, PRIMARY KEY (slot, kind, token))`,
      );
      this.storage.kv.put('schema', SCHEMA);
      this.made = true;
    }
    return this.storage.sql;
  }

  /** Whether the room holds tables of another layout. */
  outdated(): boolean {
    if (this.storage.kv.get('schema') === SCHEMA) return false;
    const own = this.storage.sql.exec(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'`);
    return own.toArray().length > 0;
  }

  /** Deletes everything the room stores, its alarm included. */
  async wipe(): Promise<void> {
    await this.storage.deleteAlarm();
    await this.storage.deleteAll();
    this.made = false;
  }

  meta(key: MetaKey): number | null {
    return this.storage.kv.get<number>(key) ?? null;
  }

  setMeta(key: MetaKey, value: number | null): void {
    if (value === null) this.storage.kv.delete(key);
    else this.storage.kv.put(key, value);
  }

  roster(): Map<number, Uint8Array> {
    const rows = this.sql.exec<{ slot: number; hash: ArrayBuffer }>(`SELECT slot, hash FROM roster`);
    return new Map(rows.toArray().map((r) => [r.slot, new Uint8Array(r.hash)]));
  }

  /** The roster slot whose hash this is, or null. */
  slotOf(hash: Uint8Array): number | null {
    for (const [slot, h] of this.roster()) if (sameHash(h, hash)) return slot;
    return null;
  }

  /**
   * Replaces the roster and deletes the registrations of slots that left it or changed their hash
   * (a different phone in a slot). Returns those slots, and the slots that are new. An unchanged
   * roster writes nothing.
   */
  setRoster(roster: Map<number, Uint8Array>): Set<number> {
    const before = this.roster();
    const changed = new Set([...before.keys(), ...roster.keys()].filter((s) => !sameHash(before.get(s), roster.get(s))));
    if (changed.size === 0) return changed;
    this.storage.transactionSync(() => {
      for (const slot of changed) {
        this.sql.exec(`DELETE FROM roster WHERE slot = ?`, slot);
        this.sql.exec(`DELETE FROM slot WHERE slot = ?`, slot);
        this.sql.exec(`DELETE FROM token WHERE slot = ?`, slot);
        const hash = roster.get(slot);
        if (hash) this.sql.exec(`INSERT INTO roster (slot, hash) VALUES (?, ?)`, slot, hash);
      }
    });
    return changed;
  }

  /** Each slot's push registration, as one row. */
  registrations(): Registration[] {
    const slots = this.sql.exec<SlotRow>(`SELECT * FROM slot ORDER BY slot`).toArray();
    const tokens = this.sql.exec<TokenRow>(`SELECT * FROM token WHERE kind IN ${PUSH_KIND_LIST}`).toArray();
    return slots.map((s) => {
      const of = (kind: TokenKind) => tokens.find((t) => t.slot === s.slot && t.kind === kind);
      const [device, start, activity, fcm] = PUSH_KINDS.map(of);
      return {
        ...s,
        device: device?.token ?? null,
        start_token: start?.token ?? null,
        start_env: start?.env ?? null,
        activity_token: activity?.token ?? null,
        activity_env: activity?.env ?? null,
        activity_started: activity?.started_at ?? null,
        fcm: fcm?.token ?? null,
      };
    });
  }

  registration(slot: number): Registration | null {
    return this.registrations().find((r) => r.slot === slot) ?? null;
  }

  /**
   * Replaces what the phone registered. What the relay remembers of the slot stays (its run, its
   * offline push, and the environment of a token sent again). The relay first tries a new card
   * token in the environment of the last start.
   */
  putRegistration(slot: number, r: RegistrationBody): void {
    const old = this.registration(slot);
    const want: Array<[TokenKind, string | null, ApnsEnv | null, number | null]> = [
      ['device', r.device, null, null],
      ['start', r.startToken, r.startToken === old?.start_token ? (old?.start_env ?? null) : null, null],
      ['activity', r.activityToken, r.activityToken === old?.activity_token ? (old?.activity_env ?? null) : (old?.start_env ?? null), r.activityStartedAt],
      ['fcm', r.fcm, null, null],
    ];
    this.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO slot (slot, env, offline_after) VALUES (?, ?, ?)
         ON CONFLICT (slot) DO UPDATE SET env = excluded.env, offline_after = excluded.offline_after`,
        slot,
        r.env,
        r.offlineAfter,
      );
      this.sql.exec(`DELETE FROM token WHERE slot = ? AND kind IN ${PUSH_KIND_LIST}`, slot);
      for (const [kind, token, env, started] of want) {
        if (token) this.sql.exec(`INSERT INTO token (slot, kind, token, env, started_at) VALUES (?, ?, ?, ?, ?)`, slot, kind, token, env, started);
      }
    });
  }

  deleteRegistration(slot: number): void {
    this.sql.exec(`DELETE FROM slot WHERE slot = ?`, slot);
    this.sql.exec(`DELETE FROM token WHERE slot = ? AND kind IN ${PUSH_KIND_LIST}`, slot);
  }

  /** Forgets one token if it is still the registered one. A registration with no token left is deleted. */
  forgetToken(slot: number, kind: TokenKind, token: string): void {
    this.sql.exec(`DELETE FROM token WHERE slot = ? AND kind = ? AND token = ?`, slot, kind, token);
    this.sql.exec(`DELETE FROM slot WHERE slot = ? AND NOT EXISTS (SELECT 1 FROM token WHERE token.slot = ? AND kind IN ${PUSH_KIND_LIST})`, slot, slot);
  }

  /** The environment that accepted this start, card, widget or control token, when it is not the registered one. */
  setTokenEnv(slot: number, kind: TokenKind, token: string, env: ApnsEnv): void {
    this.sql.exec(`UPDATE token SET env = ? WHERE slot = ? AND kind = ? AND token = ?`, env, slot, kind, token);
  }

  widgetTokens(): WidgetToken[] {
    return this.sql.exec<WidgetToken>(`SELECT slot, kind, token, env FROM token WHERE kind IN ('widget', 'control') ORDER BY slot, kind, token`).toArray();
  }

  /** Replaces the slot's widget and control tokens. A token sent again keeps the environment that accepted it. */
  putWidgetTokens(slot: number, w: WidgetsBody): void {
    const want: Array<['widget' | 'control', string]> = [...(w.widgetToken ? [['widget', w.widgetToken] as ['widget', string]] : []), ...w.controlTokens.map((t): ['control', string] => ['control', t])];
    const keep = new Set(want.map(([kind, token]) => `${kind} ${token}`));
    this.storage.transactionSync(() => {
      for (const t of this.widgetTokens()) {
        if (t.slot === slot && !keep.has(`${t.kind} ${t.token}`)) this.sql.exec(`DELETE FROM token WHERE slot = ? AND kind = ? AND token = ?`, slot, t.kind, t.token);
      }
      for (const [kind, token] of want) {
        this.sql.exec(`INSERT INTO token (slot, kind, token, env) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`, slot, kind, token, w.env);
      }
    });
  }

  deleteWidgetTokens(slot: number): void {
    this.sql.exec(`DELETE FROM token WHERE slot = ? AND kind IN ('widget', 'control')`, slot);
  }

  /** No more push-to-start for this slot in `run`; null allows one again. */
  setNoStart(slot: number, run: number | null): void {
    this.sql.exec(`UPDATE slot SET no_start_run = ? WHERE slot = ?`, run, slot);
  }

  /** Lets the relay start a card again in this run for every slot (after the relay ended the cards). */
  allowStartOfCards(): void {
    this.sql.exec(`UPDATE slot SET no_start_run = NULL`);
  }

  /** The board's last live record, for lost contact, a late end and the phones' widgets. */
  record(): Uint8Array | null {
    return this.storage.kv.get<Uint8Array>('live_record') ?? null;
  }

  /** The rest of the board's last LIVE; null when the room has none. */
  liveLast(): LiveLast | null {
    return this.storage.kv.get<LiveLast>('live_last') ?? null;
  }

  setRecord(record: Uint8Array, last: LiveLast): void {
    this.storage.kv.put('live_record', record);
    this.storage.kv.put('live_last', last);
  }

  /** Deletes the last live record and the state of its run. */
  forgetRecord(): void {
    for (const key of ['live_record', 'live_last', 'live_run', 'live_ended', 'live_end_until']) this.storage.kv.delete(key);
  }

  setOfflineSent(slots: number[], sent: boolean): void {
    for (const slot of slots) this.sql.exec(`UPDATE slot SET offline_sent = ? WHERE slot = ?`, sent ? 1 : 0, slot);
  }
}

function sameHash(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  return a !== undefined && b !== undefined && a.length === b.length && crypto.subtle.timingSafeEqual(a, b);
}
