// Widget and control pushes (iOS 26 WidgetKit and ControlKit push updates): they carry no data;
// iOS reloads the phone's widgets or controls, which fetch the board's last live record from the
// relay (`GET /v1/app/<id>/live`). A phone registers these tokens only while its "live card and
// widgets" switch is on, so they go to every slot that has them, whatever the LIVE's slot mask; at
// most once per board every 5 minutes but for a run's start and end. Apple budgets them besides.

import type { ApnsPayload, Send, WidgetToken } from './types';

/** The least time between two widget pushes of a board, but for a run's start and end. */
export const WIDGETS_GAP_S = 300;
/** How long APNs keeps a widget push for a phone that is off. */
const WIDGETS_EXPIRY_S = 900;
const CHANGED: ApnsPayload = { aps: { 'content-changed': true } };

/** One request per widget or control token. */
export function widgetRequests(tokens: WidgetToken[], boardId: string, nowS: number): Send[] {
  return tokens.map((t): Send =>
      t.kind === 'widget'
        ? {
            slot: t.slot,
            kind: 'widget',
            event: 'widgets',
            item: { env: t.env, token: t.token, pushType: 'widgets', expiration: nowS + WIDGETS_EXPIRY_S, collapseId: `${boardId}-widgets`, payload: CHANGED },
          }
        : { slot: t.slot, kind: 'control', event: 'controls', item: { env: t.env, token: t.token, pushType: 'controls', priority: 10, expiration: 0, payload: CHANGED } },
    );
}
