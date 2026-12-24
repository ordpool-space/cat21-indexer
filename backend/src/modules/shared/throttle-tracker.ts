import { isIP } from 'node:net';

import type { ThrottlerModuleOptions } from '@nestjs/throttler';

/** The request fields the tracker reads (a Fastify request carries all three). */
interface TrackedRequest {
  ip?: string;
  headers?: Record<string, string | string[] | undefined>;
  socket?: { remoteAddress?: string };
}

/** cloudflared connects to the backend over loopback; nothing else is a trusted proxy. */
function isLoopback(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

/** The eight 16-bit groups of an IPv6 address, `::` expanded; null if it does not parse. */
function ipv6Groups(address: string): string[] | null {
  const [head, tail, extra] = address.split('::');
  if (extra !== undefined) return null;
  const left = head ? head.split(':') : [];
  const right = tail !== undefined && tail !== '' ? tail.split(':') : [];
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  if (fill < 0) return null;
  const groups = [...left, ...Array<string>(fill).fill('0'), ...right];
  return groups.length === 8 ? groups.map((g) => g.toLowerCase().replace(/^0+(?=.)/, '')) : null;
}

/**
 * The bucket an address is counted in: an IPv4 address on its own (also when
 * written IPv4-mapped, `::ffff:a.b.c.d`), an IPv6 address by its /64. One
 * subscriber usually holds a whole /64, so counting single IPv6 addresses
 * would hand one client 2^64 fresh budgets.
 */
export function addressBucket(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return mapped[1];
  if (isIP(address) !== 6) return address;
  const groups = ipv6Groups(address);
  return groups ? `${groups.slice(0, 4).join(':')}::/64` : address;
}

/**
 * Throttler tracker: the visitor's address as Cloudflare saw it.
 *
 * - From the tunnel (the socket peer is loopback, where cloudflared connects),
 *   `CF-Connecting-IP` names the visitor; Cloudflare sets it on every request
 *   and overwrites any value a client sent.
 * - From anywhere else the header is ignored, so a client that reaches the
 *   port directly cannot pick its own bucket; `req.ip` applies (Fastify
 *   trusts X-Forwarded-For only from loopback, see main.ts).
 *
 * IPv6 visitors are counted per /64 (`addressBucket`).
 */
export function throttleTracker(req: TrackedRequest): string {
  const header = req.headers?.['cf-connecting-ip'];
  const cf = typeof header === 'string' ? header.trim() : undefined;
  const address = isLoopback(req.socket?.remoteAddress) && cf && isIP(cf) ? cf : req.ip ?? 'unknown';
  return addressBucket(address);
}

/**
 * Throttler configuration of the app. Not a global guard: routes opt in with
 * `@UseGuards(ThrottlerGuard)` and their own `@Throttle(...)` budget. The
 * storage is app.module.ts's to add: one object here would carry counts from
 * one test app to the next.
 */
export const THROTTLER_OPTIONS = {
  throttlers: [{ ttl: 60_000, limit: 30 }],
  getTracker: (req) => throttleTracker(req as TrackedRequest),
} satisfies ThrottlerModuleOptions;
