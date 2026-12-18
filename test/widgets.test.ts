import { runInDurableObject } from 'cloudflare:test';
import { exports } from 'cloudflare:workers';
import type { BoardRoom } from '../src/boardRoom';
import { describe, expect, it } from 'vitest';
import { apnsRequest } from '../src/push/apns';
import { parseWidgets } from '../src/push/registry';
import { widgetRequests } from '../src/push/widgets';
import type { ApnsItem } from '../src/push/types';
import { concat, hex, sha256 } from './bytes';
import { alarmAt, alarmTime, base64url, eventually, fakeBoard, fakeSender, freshIp, HOST, meta, register, room, setClock, type FakeBoardSocket, widgetTokens } from './fakes';

const T1 = hex('01'.repeat(32));
const T2 = hex('02'.repeat(32));
const WIDGET = 'a1'.repeat(40);
const CONTROL_1 = 'b1'.repeat(40);
const CONTROL_2 = 'b2'.repeat(40);
const CARD = 'c1'.repeat(40);
const NOW = 1_900_000_000_000;
const NOW_S = NOW / 1000;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const RUN = 0x0102_0003;

/** `00 07` ‖ event ‖ flags ‖ u32 run ‖ slots ‖ a 28-byte record of `fill`. */
function live(event: number, fill: number, o: { important?: boolean; slots?: number } = {}): Uint8Array {
  const flags = (o.important ?? event !== 1) ? 1 : 0;
  return concat(new Uint8Array([0, 7, event, flags, RUN & 0xff, (RUN >> 8) & 0xff, (RUN >> 16) & 0xff, RUN >>> 24, o.slots ?? 0b10]), new Uint8Array(28).fill(fill));
}

/** A signed-in board with phones in slots 1 (T1) and 2 (T2), the clock at NOW. */
async function board(): Promise<FakeBoardSocket> {
  const b = await fakeBoard();
  await b.signIn();
  await b.roster([
    [1, await sha256(T1)],
    [2, await sha256(T2)],
  ]);
  await setClock(b.id, NOW);
  return b;
}

function widgets(id: string, token: Uint8Array, body: object | null, method = 'PUT'): Promise<Response> {
  return register(id, token, body, method, '/widgets');
}

function fetchLive(id: string, token: Uint8Array, method = 'GET'): Promise<Response> {
  return exports.default.fetch(`https://${HOST}/v1/app/${id}/live`, {
    method,
    headers: { Authorization: `Bearer ${base64url(token)}`, 'CF-Connecting-IP': freshIp() },
  });
}

/** The pushes sent so far, as `type token`. */
async function sent(sender: { items(): Promise<ApnsItem[]> }): Promise<string[]> {
  return (await sender.items()).map((i) => `${i.pushType} ${i.token.slice(0, 2)}`);
}

describe('widget and control tokens', () => {
  it('parses a body of env and at least one token; control tokens at most 4, duplicates once', () => {
    expect(parseWidgets(JSON.stringify({ env: 'sandbox', widgetToken: WIDGET }))).toEqual({ env: 'sandbox', widgetToken: WIDGET, controlTokens: [] });
    expect(parseWidgets(JSON.stringify({ env: 'production', controlTokens: [CONTROL_1, CONTROL_1, CONTROL_2] }))).toEqual({
      env: 'production',
      widgetToken: null,
      controlTokens: [CONTROL_1, CONTROL_2],
    });
    for (const bad of [
      {},
      { env: 'sandbox' },
      { env: 'sandbox', widgetToken: null, controlTokens: [] },
      { env: 'dev', widgetToken: WIDGET },
      { env: 'sandbox', widgetToken: 'XYZ' },
      { env: 'sandbox', widgetToken: 'a'.repeat(514) },
      { env: 'sandbox', controlTokens: CONTROL_1 },
      { env: 'sandbox', controlTokens: [CONTROL_1, 5] },
      { env: 'sandbox', controlTokens: Array(5).fill(CONTROL_1) },
      { env: 'sandbox', widgetToken: WIDGET, extra: 1 },
    ]) {
      expect(parseWidgets(JSON.stringify(bad)), JSON.stringify(bad)).toBeNull();
    }
  });

  it('PUT replaces the slot\'s tokens, DELETE clears them; DELETE /push leaves them; a roster change drops them', async () => {
    const b = await board();
    expect((await widgets(b.id, T1, { env: 'sandbox', widgetToken: WIDGET, controlTokens: [CONTROL_1] })).status).toBe(204);
    expect((await widgets(b.id, T2, { env: 'production', controlTokens: [CONTROL_2] })).status).toBe(204);
    const sorted = async () => (await widgetTokens(b.id)).sort((x, y) => `${x.slot}${x.kind}`.localeCompare(`${y.slot}${y.kind}`));
    expect(await sorted()).toEqual([
      { slot: 1, kind: 'control', token: CONTROL_1, env: 'sandbox' },
      { slot: 1, kind: 'widget', token: WIDGET, env: 'sandbox' },
      { slot: 2, kind: 'control', token: CONTROL_2, env: 'production' },
    ]);
    expect((await widgets(b.id, T1, { env: 'sandbox', widgetToken: WIDGET })).status).toBe(204);
    expect((await widgetTokens(b.id)).filter((r) => r.slot === 1)).toEqual([{ slot: 1, kind: 'widget', token: WIDGET, env: 'sandbox' }]);
    expect((await register(b.id, T1, null, 'DELETE')).status).toBe(204);
    expect((await widgetTokens(b.id)).filter((r) => r.slot === 1)).toHaveLength(1);
    expect((await widgets(b.id, T1, null, 'DELETE')).status).toBe(204);
    expect((await widgetTokens(b.id)).map((r) => r.slot)).toEqual([2]);
    await b.roster([[1, await sha256(T1)]]);
    expect(await widgetTokens(b.id)).toEqual([]);
  });

  it('answers 400 for a bad body, 401 for a token not in the roster, 405 for another method', async () => {
    const b = await board();
    expect((await widgets(b.id, T1, { env: 'sandbox' })).status).toBe(400);
    expect((await widgets(b.id, hex('03'.repeat(32)), { env: 'sandbox', widgetToken: WIDGET })).status).toBe(401);
    expect((await widgets(b.id, T1, { env: 'sandbox', widgetToken: WIDGET }, 'POST')).status).toBe(405);
    expect(await widgetTokens(b.id)).toEqual([]);
  });
});

describe('the last live record', () => {
  it('is served to a phone with widget tokens or an FCM registration; 204 before any LIVE or to a phone without; 401 outside the roster', async () => {
    const b = await board();
    await widgets(b.id, T1, { env: 'sandbox', widgetToken: WIDGET });
    let r = await fetchLive(b.id, T1);
    expect(r.status).toBe(204);
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    await fakeSender(b.id);
    // The LIVE is only for slot 2; slot 1's widgets also get it.
    b.send(live(0, 9, { slots: 0b100 }));
    await eventually(async () => (await meta(b.id, 'widgets_sent')) !== null);
    r = await fetchLive(b.id, T1);
    expect(r.status).toBe(200);
    expect(r.headers.get('Cache-Control')).toBe('no-store');
    expect(await r.json()).toEqual({ record: btoa(String.fromCharCode(...new Uint8Array(28).fill(9))), event: 'start', receivedAt: NOW_S, online: true, lastSeen: expect.any(Number) });
    expect((await fetchLive(b.id, T2)).status).toBe(204);
    // An Android phone's FCM registration gets it too.
    expect((await register(b.id, T2, { fcm: `fcm:${'a'.repeat(40)}` })).status).toBe(204);
    expect((await fetchLive(b.id, T2)).status).toBe(200);
    expect((await fetchLive(b.id, hex('03'.repeat(32)))).status).toBe(401);
    expect((await fetchLive(b.id, T1, 'POST')).status).toBe(405);
    await setClock(b.id, NOW + 1000);
    b.ws.close(1000);
    await b.closed;
    await eventually(async () => (await meta(b.id, 'last_seen')) === NOW_S + 1);
    expect(await (await fetchLive(b.id, T1)).json()).toMatchObject({ event: 'start', online: false, lastSeen: NOW_S + 1 });
  });

  it("is deleted when the run's final card goes and no phone reads it; a phone with widgets keeps it", async () => {
    const plain = await board();
    await fakeSender(plain.id);
    plain.send(live(2, 9));
    await eventually(async () => (await meta(plain.id, 'live_end_until')) === NOW_S + 300);
    await alarmAt(plain.id, NOW + 5 * MIN);
    expect(await record(plain.id)).toBeNull();
    expect(await meta(plain.id, 'live_end_until')).toBeNull();

    const read = await board();
    await widgets(read.id, T1, { env: 'sandbox', widgetToken: WIDGET });
    await fakeSender(read.id);
    read.send(live(2, 9));
    await eventually(async () => (await meta(read.id, 'live_end_until')) === NOW_S + 300);
    await alarmAt(read.id, NOW + 5 * MIN);
    expect(await record(read.id)).not.toBeNull();
  });

  it('goes 90 days after the board was last seen; the phones stay until 400 days, then the room answers 401', async () => {
    const b = await board();
    await widgets(b.id, T1, { env: 'sandbox', widgetToken: WIDGET });
    await fakeSender(b.id);
    b.send(live(0, 9));
    await eventually(async () => (await record(b.id)) !== null);
    b.ws.close(1000);
    await b.closed;
    await eventually(async () => (await meta(b.id, 'last_seen')) !== null);
    const seen = (await meta(b.id, 'last_seen'))! * 1000;
    await alarmAt(b.id, seen + 90 * DAY);
    expect(await record(b.id)).toBeNull();
    expect((await fetchLive(b.id, T1)).status).toBe(204);
    await alarmAt(b.id, seen + 400 * DAY);
    expect((await fetchLive(b.id, T1)).status).toBe(401);
  });
});

/** The room's last live record, or null. */
function record(id: string): Promise<Uint8Array | null> {
  return runInDurableObject(room(id), (o: BoardRoom) => o.store.record());
}

describe('widget and control pushes', () => {
  it('carry no data: widgets with no priority, a 15-minute expiry and a collapse id; controls at 10, expiring at once', () => {
    const [w, c] = widgetRequests(
      [
        { slot: 1, kind: 'widget', token: WIDGET, env: 'sandbox' },
        { slot: 2, kind: 'control', token: CONTROL_1, env: 'production' },
      ],
      'board',
      NOW_S,
    ).map((s) => s.item as ApnsItem);
    const changed = { aps: { 'content-changed': true } };
    expect(w).toEqual({ env: 'sandbox', token: WIDGET, pushType: 'widgets', expiration: NOW_S + 900, collapseId: 'board-widgets', payload: changed });
    expect(c).toEqual({ env: 'production', token: CONTROL_1, pushType: 'controls', priority: 10, expiration: 0, payload: changed });
    const wr = apnsRequest(w, 'app.example', 'jwt');
    expect(wr.headers.get('apns-topic')).toBe('app.example.push-type.widgets');
    expect(wr.headers.get('apns-push-type')).toBe('widgets');
    expect(wr.headers.get('apns-priority')).toBeNull();
    const cr = apnsRequest(c, 'app.example', 'jwt');
    expect(cr.headers.get('apns-topic')).toBe('app.example.push-type.controls');
    expect(cr.headers.get('apns-priority')).toBe('10');
    expect(cr.headers.get('apns-expiration')).toBe('0');
  });

  it('go on a run\'s start and end at once, on an important update at most every 5 minutes (held back, not lost), never on the heartbeat', async () => {
    const b = await board();
    await widgets(b.id, T1, { env: 'sandbox', widgetToken: WIDGET });
    await widgets(b.id, T2, { env: 'sandbox', controlTokens: [CONTROL_1] });
    const sender = await fakeSender(b.id);
    b.send(live(0, 1));
    await eventually(async () => (await sender.items()).length === 2);
    expect(await sent(sender)).toEqual(['widgets a1', 'controls b1']);
    await setClock(b.id, NOW + MIN);
    b.send(live(1, 2, { important: false }));
    b.send(live(1, 3, { important: true }));
    b.send(live(1, 4, { important: true }));
    await eventually(async () => (await meta(b.id, 'widgets_due')) === NOW_S + 300);
    expect(await sender.items()).toHaveLength(2);
    // The alarm comes at that time or earlier (the keepalive deadline can set it earlier).
    expect(await alarmTime(b.id)).toBeLessThanOrEqual(NOW + 5 * MIN);
    await alarmAt(b.id, NOW + 5 * MIN - 1);
    expect(await sender.items()).toHaveLength(2);
    await alarmAt(b.id, NOW + 5 * MIN);
    expect(await sender.items()).toHaveLength(4);
    expect(await meta(b.id, 'widgets_due')).toBeNull();
    // An end goes immediately, also within the 5 minutes.
    await setClock(b.id, NOW + 6 * MIN);
    b.send(live(2, 5));
    await eventually(async () => (await sender.items()).length === 6);
  });

  it('go to phones with tokens only, and a token dead in both environments is forgotten, one taken in the other kept there', async () => {
    const b = await board();
    await widgets(b.id, T1, { env: 'sandbox', widgetToken: WIDGET, controlTokens: [CONTROL_1] });
    const sender = await fakeSender(b.id, (i) => (i.token === WIDGET ? 'gone' : i.env === 'sandbox' ? 'gone' : 'sent'));
    b.send(live(0, 1, { slots: 0b110 }));
    await eventually(async () => (await sender.items()).length === 4);
    expect(await widgetTokens(b.id)).toEqual([{ slot: 1, kind: 'control', token: CONTROL_1, env: 'production' }]);
  });

  it('say lost contact at 6 minutes and the board\'s return, with no card anywhere', async () => {
    const b = await board();
    await widgets(b.id, T1, { env: 'sandbox', widgetToken: WIDGET });
    await register(b.id, T2, { env: 'sandbox', activityToken: null, startToken: CARD });
    const sender = await fakeSender(b.id);
    b.send(live(0, 1));
    await eventually(async () => (await sender.items()).length >= 1);
    const before = (await sender.items()).length;
    await setClock(b.id, NOW + 1000);
    b.ws.close(1000);
    await b.closed;
    await eventually(async () => (await meta(b.id, 'last_seen')) === NOW_S + 1);
    expect(await alarmTime(b.id)).toBe(NOW + 1000 + 6 * MIN);
    await alarmAt(b.id, NOW + 1000 + 6 * MIN);
    expect((await sent(sender)).slice(before)).toEqual(['widgets a1']);
    expect(await alarmTime(b.id)).not.toBe(NOW + 1000 + 60 * MIN);
    // The board is back at 16 minutes: after the 5-minute gap, so it goes immediately.
    await setClock(b.id, NOW + 16 * MIN);
    const again = await fakeBoard({ keyOf: b.keys });
    await again.signIn();
    await eventually(async () => (await sender.items()).length === before + 2);
  });
});
