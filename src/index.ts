// The relay's stateless front. It checks the path and TLS, counts connects per client address and
// checks the subprotocol. Then it gives the WebSocket upgrade to the board's Durable Object (one per
// board id). A phone's push registration calls (`/v1/app/<id>/push…`) are plain HTTP. They go to the
// same object, as does the phone's fetch of the board's last live record (`/v1/app/<id>/live`).

import { BoardRoom } from './boardRoom';
import { type Env, apnsAvailable, fcmAvailable, pushAvailable } from './env';
import { PushSender } from './push/pushSender';
import { REGISTRATION_MAX } from './push/registry';
import { SUBPROTOCOL, parsePath } from './wire';

function offersSubprotocol(request: Request): boolean {
  const offered = request.headers.get('Sec-WebSocket-Protocol') ?? '';
  return offered.split(',').some((p) => p.trim() === SUBPROTOCOL);
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The rate-limit key of a client address: an IPv4 address as is, an IPv6 address by its /64. */
export function limitKey(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head, tail = ''] = ip.split('%')[0].toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = ip.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return `${groups
    .slice(0, 4)
    .map((g) => (parseInt(g, 16) || 0).toString(16))
    .join(':')}::/64`;
}

export async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/v1/version') {
    return Response.json({ commit: env.COMMIT ?? null, apns: apnsAvailable(env), fcm: fcmAvailable(env) }, { headers: { 'Cache-Control': 'no-store' } });
  }
  const path = parsePath(url.pathname);
  if (!path) return new Response('Not found', { status: 404 });
  if (url.protocol !== 'https:' && !LOCAL_HOSTS.has(url.hostname)) return new Response('TLS required', { status: 403 });
  const limiter = path.role === 'board' ? env.BOARD_CONNECTS : env.APP_CONNECTS;
  const { success } = await limiter.limit({ key: limitKey(request.headers.get('CF-Connecting-IP') ?? '') });
  if (!success) return new Response('Too many connects', { status: 429 });
  if (path.role === 'board' || path.role === 'app') {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('WebSocket only', { status: 426, headers: { Upgrade: 'websocket' } });
    }
    if (!offersSubprotocol(request)) return new Response(`Subprotocol ${SUBPROTOCOL} required`, { status: 400 });
  } else if (request.method === 'PUT' || request.method === 'POST') {
    if (!pushAvailable(env)) return new Response('push not available', { status: 501 });
    // The body's size is known before the board's room reads it.
    const length = request.headers.get('Content-Length');
    if (request.body !== null && length === null) return new Response('Length required', { status: 411 });
    if (Number(length ?? 0) > REGISTRATION_MAX) return new Response('Too large', { status: 413 });
  }
  return env.BOARD.getByName(path.id).fetch(request);
}

export default { fetch: handle } satisfies ExportedHandler<Env>;
export { BoardRoom, PushSender };
