// What a board's room keeps in its SQLite storage:
// - the roster (slot → SHA-256 of that phone's relay token);
// - one push registration per roster slot, and the slots' widget and control tokens;
// - a few numbers (when the relay last saw the board, the live cards' run, the widget push rate);
// - the board's last live record with its event, run and arrival.
// The store makes the tables on first use. Thus a room that `wipe` emptied (a forgotten board, or
// an id that no board ever signed in to) holds nothing until its next use. A room from a relay
// before the first release can also hold `push` and `meta` tables of an earlier layout. The store
// does not read them, and they go with the room.

import type { RegistrationBody, WidgetsBody } from './push/registry';
import type { ApnsEnv, Registration, TokenKind, WidgetToken } from './push/types';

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
  run: number;
  /** When the relay got it, UTC seconds. */
  at: number;
}


const TOKEN_COLUMN: Record<'device' | 'start' | 'activity' | 'fcm', string> = { device: 'device', start: 'start_token', activity: 'activity_token', fcm: 'fcm' };

export class Store {
  private made = false;

  constructor(private readonly storage: DurableObjectStorage) {}

  private get sql(): SqlStorage {
    if (!this.made) {
      this.storage.sql.exec(`CREATE TABLE IF NOT EXISTS roster (slot INTEGER PRIMARY KEY, hash BLOB NOT NULL)`);
      this.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS registration (slot INTEGER PRIMARY KEY, env TEXT NOT NULL, device TEXT,
           offline_after INTEGER NOT NULL DEFAULT 0, offline_sent INTEGER NOT NULL DEFAULT 0,
           start_token TEXT, activity_token TEXT, activity_started INTEGER, ios TEXT,
           no_start_run INTEGER, start_env TEXT, activity_env TEXT)`,
      );
      this.storage.sql.exec(
        `CREATE TABLE IF NOT EXISTS widget_token (slot INTEGER NOT NULL, kind TEXT NOT NULL, token TEXT NOT NULL,
           env TEXT NOT NULL, PRIMARY KEY (slot, kind, token))`,
      );
      // A room made with an earlier table layout does not have these columns; this adds them.
      for (const column of ['start_env TEXT', 'activity_env TEXT', 'fcm TEXT']) {
        try {
          this.storage.sql.exec(`ALTER TABLE registration ADD COLUMN ${column}`);
        } catch {
          // already there
        }
      }
      this.made = true;
    }
    return this.storage.sql;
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
   * (a different phone in a slot). Returns those slots, and the slots that are new.
   */
  setRoster(roster: Map<number, Uint8Array>): Set<number> {
    const before = this.roster();
    const changed = new Set([...before.keys(), ...roster.keys()].filter((s) => !sameHash(before.get(s), roster.get(s))));
    this.storage.transactionSync(() => {
      this.sql.exec(`DELETE FROM roster`);
      for (const [slot, hash] of roster) this.sql.exec(`INSERT INTO roster (slot, hash) VALUES (?, ?)`, slot, hash);
      for (const slot of changed) {
        this.sql.exec(`DELETE FROM registration WHERE slot = ?`, slot);
        this.sql.exec(`DELETE FROM widget_token WHERE slot = ?`, slot);
      }
    });
    return changed;
  }

  registrations(): Registration[] {
    return this.sql.exec<Registration>(`SELECT * FROM registration ORDER BY slot`).toArray();
  }

  registration(slot: number): Registration | null {
    return this.sql.exec<Registration>(`SELECT * FROM registration WHERE slot = ?`, slot).toArray()[0] ?? null;
  }

  /**
   * Replaces what the phone registered. What the relay remembers of the slot stays (its run, and the
   * environment of a token sent again). The relay first tries a new card token in the environment of
   * the last start.
   */
  putRegistration(slot: number, r: RegistrationBody): void {
    this.sql.exec(
      `INSERT INTO registration (slot, env, device, offline_after, start_token, activity_token, activity_started, ios, fcm)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (slot) DO UPDATE SET env = excluded.env, device = excluded.device, offline_after = excluded.offline_after,
         fcm = excluded.fcm,
         start_token = excluded.start_token, activity_token = excluded.activity_token,
         activity_started = excluded.activity_started, ios = excluded.ios,
         start_env = CASE WHEN registration.start_token IS excluded.start_token THEN registration.start_env END,
         activity_env = CASE WHEN excluded.activity_token IS NULL THEN NULL
           WHEN registration.activity_token IS excluded.activity_token THEN registration.activity_env
           ELSE registration.start_env END`,
      slot,
      r.env,
      r.device,
      r.offlineAfter,
      r.startToken,
      r.activityToken,
      r.activityStartedAt,
      r.iosVersion,
      r.fcm,
    );
  }

  deleteRegistration(slot: number): void {
    this.sql.exec(`DELETE FROM registration WHERE slot = ?`, slot);
  }

  /** Forgets one token if it is still the registered one. A registration with no token left is deleted. */
  forgetToken(slot: number, kind: TokenKind, token: string): void {
    if (kind === 'widget' || kind === 'control') {
      this.sql.exec(`DELETE FROM widget_token WHERE slot = ? AND kind = ? AND token = ?`, slot, kind, token);
      return;
    }
    const column = TOKEN_COLUMN[kind];
    this.sql.exec(`UPDATE registration SET ${column} = NULL WHERE slot = ? AND ${column} = ?`, slot, token);
    this.sql.exec(`UPDATE registration SET activity_started = NULL, activity_env = NULL WHERE slot = ? AND activity_token IS NULL`, slot);
    this.sql.exec(`UPDATE registration SET start_env = NULL WHERE slot = ? AND start_token IS NULL`, slot);
    this.sql.exec(`DELETE FROM registration WHERE slot = ? AND device IS NULL AND start_token IS NULL AND activity_token IS NULL AND fcm IS NULL`, slot);
  }

  /** The environment that accepted this start, card, widget or control token, when it is not the registered one. */
  setTokenEnv(slot: number, kind: Exclude<TokenKind, 'device' | 'fcm'>, token: string, env: ApnsEnv): void {
    if (kind === 'widget' || kind === 'control') {
      this.sql.exec(`UPDATE widget_token SET env = ? WHERE slot = ? AND kind = ? AND token = ?`, env, slot, kind, token);
      return;
    }
    const [column, envColumn] = kind === 'start' ? ['start_token', 'start_env'] : ['activity_token', 'activity_env'];
    this.sql.exec(`UPDATE registration SET ${envColumn} = ? WHERE slot = ? AND ${column} = ?`, env, slot, token);
  }

  widgetTokens(): WidgetToken[] {
    return this.sql.exec<WidgetToken>(`SELECT slot, kind, token, env FROM widget_token ORDER BY slot, kind, token`).toArray();
  }

  /** Replaces the slot's widget and control tokens. A token sent again keeps the environment that accepted it. */
  putWidgetTokens(slot: number, w: WidgetsBody): void {
    const want: Array<['widget' | 'control', string]> = [...(w.widgetToken ? [['widget', w.widgetToken] as ['widget', string]] : []), ...w.controlTokens.map((t): ['control', string] => ['control', t])];
    const keep = new Set(want.map(([kind, token]) => `${kind} ${token}`));
    this.storage.transactionSync(() => {
      for (const t of this.widgetTokens()) {
        if (t.slot === slot && !keep.has(`${t.kind} ${t.token}`)) this.sql.exec(`DELETE FROM widget_token WHERE slot = ? AND kind = ? AND token = ?`, slot, t.kind, t.token);
      }
      for (const [kind, token] of want) {
        this.sql.exec(`INSERT INTO widget_token (slot, kind, token, env) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`, slot, kind, token, w.env);
      }
    });
  }

  deleteWidgetTokens(slot: number): void {
    this.sql.exec(`DELETE FROM widget_token WHERE slot = ?`, slot);
  }

  /** No more push-to-start for this slot in `run`. */
  setNoStart(slot: number, run: number): void {
    this.sql.exec(`UPDATE registration SET no_start_run = ? WHERE slot = ?`, run, slot);
  }

  /** Lets the relay start a card again in this run for each slot that has a card (the relay ends these cards). */
  allowStartOfCards(): void {
    this.sql.exec(`UPDATE registration SET no_start_run = NULL WHERE activity_token IS NOT NULL`);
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

  setOfflineSent(slots: number[], sent: boolean): void {
    for (const slot of slots) this.sql.exec(`UPDATE registration SET offline_sent = ? WHERE slot = ?`, sent ? 1 : 0, slot);
  }
}

function sameHash(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  return a !== undefined && b !== undefined && a.length === b.length && crypto.subtle.timingSafeEqual(a, b);
}
