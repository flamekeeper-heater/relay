// What the board's room keeps per phone and what it gives the APNs sender.

export type ApnsEnv = 'sandbox' | 'production';
export type PushType = 'alert' | 'liveactivity' | 'widgets' | 'controls';

/** The JSON body of one APNs request. */
export type ApnsPayload = Record<string, unknown>;

/** One roster slot's row: what the phone registered, and what the relay remembers of its card. */
export type Registration = {
  slot: number;
  env: ApnsEnv;
  /** The APNs device token (alerts), lowercase hex. */
  device: string | null;
  /** Minutes before a "heater offline" push; 0 off. */
  offline_after: number;
  /** 1 when the relay sent that push in the current absence. */
  offline_sent: number;
  /** The Live Activity push-to-start token. */
  start_token: string | null;
  /** The update token of the phone's current card, and when that card started (UTC seconds). */
  activity_token: string | null;
  activity_started: number | null;
  /**
   * The APNs environment that accepted the start token or the card token, when it is not `env`. iOS
   * can give a development build the Live Activity tokens of a production (TestFlight) install.
   */
  start_env: ApnsEnv | null;
  activity_env: ApnsEnv | null;
  /** The phone's iOS version, `major.minor[.patch]`. */
  ios: string | null;
  /** An Android phone's FCM registration token (alerts). Such a row has no APNs token, and its `env` is unused. */
  fcm: string | null;
  /** The run in which this phone gets no more push-to-start: it got one, or the user swiped its card away. */
  no_start_run: number | null;
};

/** A widget or control push token of a slot (iOS 26), and the APNs environment that takes it. */
export type WidgetToken = {
  slot: number;
  kind: 'widget' | 'control';
  token: string;
  env: ApnsEnv;
};

/** Which of a slot's tokens a push goes to. */
export type TokenKind = 'device' | 'start' | 'activity' | 'widget' | 'control' | 'fcm';

export interface ApnsItem {
  env: ApnsEnv;
  /** The token the push goes to, lowercase hex. */
  token: string;
  pushType: PushType;
  /** `apns-priority`: 10 immediately, 5 when convenient for the phone. With none, APNs uses 10. */
  priority?: 5 | 10;
  /** `apns-expiration`, UTC seconds. */
  expiration: number;
  /** `apns-collapse-id`: a later push with the same id replaces this one on the phone. */
  collapseId?: string;
  payload: ApnsPayload;
}

/** One FCM HTTP v1 message to an Android phone: data only. The phone's app shows the notification. */
export interface FcmItem {
  service: 'fcm';
  /** The phone's FCM registration token. */
  token: string;
  /** `android.priority`: `high` wakes the phone immediately. */
  priority: 'high' | 'normal';
  /** `android.ttl`: the seconds that FCM keeps it for a phone that is off. */
  ttlS: number;
  /** `android.collapse_key`: a later message with the same key replaces this one if FCM did not deliver it. */
  collapseKey?: string;
  /** The message's data; FCM takes string values only. */
  data: Record<string, string>;
}

/** A request to APNs or to FCM. */
export type PushItem = ApnsItem | FcmItem;

export const isFcm = (i: PushItem): i is FcmItem => 'service' in i && i.service === 'fcm';

/**
 * One APNs or FCM request for a slot. It has the token that it uses (a `gone` answer forgets that
 * token). It also has what to record when APNs accepts it: the card is over (`forgetCard`), or the
 * relay sent a push-to-start in `run` (`started`). `next` goes only after APNs accepts this one (a
 * renewal: the old card's end).
 */
export interface Send {
  slot: number;
  kind: TokenKind;
  /** For the log: `alert`, the Live Activity event, or `widgets` / `controls`. */
  event: 'alert' | 'start' | 'update' | 'end' | 'widgets' | 'controls';
  item: PushItem;
  after?: 'forgetCard' | 'started';
  run?: number;
  next?: Send;
}

/**
 * `gone`: the token is not valid, so the relay forgets it. This is APNs' 410, BadDeviceToken and
 * DeviceTokenNotForTopic, and FCM's UNREGISTERED and SENDER_ID_MISMATCH.
 */
export type ApnsOutcome = 'sent' | 'gone' | 'failed';

/** Sends the items; answers one outcome per item, in order. */
export type PushSend = (items: PushItem[]) => Promise<ApnsOutcome[]>;
