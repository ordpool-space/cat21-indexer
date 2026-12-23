import { CanActivate, ExecutionContext, Injectable, Logger, UnauthorizedException, applyDecorators, createParamDecorator } from '@nestjs/common';
import { ApiHeader } from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import {
  buildCat21SessionMessage, buildCat21SessionMessageV1, readCat21SessionMessage, readCat21SessionMessageV1, type ReadCat21SessionResult,
} from 'ordpool-sdk/cat21-session';
import { verifyBip322Signature } from 'ordpool-sdk/cat21-validation';

type SessionTextReason = Extract<ReadCat21SessionResult, { ok: false }>['reason'];

/** The code a client gets for each reason the SDK refuses a session text. */
const TEXT_CODES: Record<SessionTextReason, string> = {
  'not-a-session-message': 'session-not-a-session-message',
  'malformed-address': 'session-malformed-address',
  'malformed-timestamp': 'session-malformed-timestamp',
  'session-expired': 'session-expired',
  'session-too-far-in-future': 'session-too-far-in-future',
};

/** The session texts a signature may stand for. Wallets sign either, so each request is held against both. */
const SESSION_TEXTS = [
  { build: buildCat21SessionMessage, read: readCat21SessionMessage },
  { build: buildCat21SessionMessageV1, read: readCat21SessionMessageV1 },
];

/**
 * Session-token capability guard for orderbook mutations.
 *
 * Attach via `@UseGuards(Cat21SessionGuard)` on any controller
 * method that must be authenticated by "the address that will perform
 * the action". The client submits three request headers:
 *
 *   X-Cat21-Session-Address       — the ordinals address the caller
 *                                     controls (must match target)
 *   X-Cat21-Session-Valid-Until   — ISO-8601 timestamp the session
 *                                     was signed for
 *   X-Cat21-Session-Signature     — base64 BIP-322 signature over one
 *                                     of the SDK's two session texts
 *
 * The guard rebuilds both texts from the headers, has the SDK read them
 * back (address spelling, end of the session), and verifies the signature
 * via the SDK's shared BIP-322 primitive against each.
 * The verified address is stashed on `request.cat21SessionAddress`;
 * controllers read it via the `@Cat21SessionAddress()` param decorator
 * and assert it matches the action's target.
 *
 * See workspace CLAUDE.md philosophy: this is a bearer capability for
 * a bounded window. The security investment is the wallet popup at
 * PSBT sign-time, not per-mutation BIP-322 fatigue.
 */
@Injectable()
export class Cat21SessionGuard implements CanActivate {
  private readonly logger = new Logger(Cat21SessionGuard.name);

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<FastifyRequest & { cat21SessionAddress?: string }>();

    const address = readHeader(req, 'x-cat21-session-address');
    const validUntilIso = readHeader(req, 'x-cat21-session-valid-until');
    const signatureBase64 = readHeader(req, 'x-cat21-session-signature');

    if (!address || !validUntilIso || !signatureBase64) {
      throw new UnauthorizedException({
        code: 'session-headers-missing',
        detail:
          'Requires X-Cat21-Session-Address, X-Cat21-Session-Valid-Until, and X-Cat21-Session-Signature headers.',
      });
    }

    const nowMs = Date.now();
    let refusal: { reason: string; detail?: string } | undefined;
    for (const { build, read } of SESSION_TEXTS) {
      const message = build({ address, validUntilIso });
      const session = read(message, nowMs);
      if (!session.ok) {
        throw new UnauthorizedException({
          code: TEXT_CODES[session.reason],
          detail: `X-Cat21-Session-Address or X-Cat21-Session-Valid-Until: ${session.reason} (${address}, ${validUntilIso}).`,
        });
      }
      const result = verifyBip322Signature({ address, message, signatureBase64 });
      if (result.ok) {
        req.cat21SessionAddress = address;
        return true;
      }
      refusal ??= result;
    }
    throw new UnauthorizedException({
      code: `session-${refusal?.reason}`,
      detail: refusal?.detail ?? `BIP-322 verify rejected: ${refusal?.reason}`,
    });
  }
}

/**
 * Param decorator that reads the address the guard verified. Throws
 * on internal misuse (decorator applied to a route without the guard
 * or before the guard ran) — the address is populated only when the
 * guard has approved the request.
 */
export const Cat21SessionAddress = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string => {
    const req = ctx.switchToHttp().getRequest<FastifyRequest & { cat21SessionAddress?: string }>();
    const addr = req.cat21SessionAddress;
    if (!addr) {
      throw new Error(
        '@Cat21SessionAddress() used on a route without @UseGuards(Cat21SessionGuard)',
      );
    }
    return addr;
  },
);

/**
 * Declare the three session-token request headers on an endpoint so the OpenAPI
 * contract (and every generated client) document what Cat21SessionGuard reads.
 * Apply to each session-guarded mutation alongside the guard.
 */
export function ApiSessionHeaders(): MethodDecorator & ClassDecorator {
  return applyDecorators(
    ApiHeader({ name: 'X-Cat21-Session-Address', required: true, description: 'Ordinals address the caller controls (the BIP-322 signer).' }),
    ApiHeader({ name: 'X-Cat21-Session-Valid-Until', required: true, description: 'ISO-8601 expiry the signature commits to (at most 24 hours and 5 minutes ahead).' }),
    ApiHeader({ name: 'X-Cat21-Session-Signature', required: true, description: 'base64 BIP-322 signature over the canonical session message.' }),
  );
}

function readHeader(req: FastifyRequest, name: string): string | null {
  const v = req.headers[name];
  if (typeof v === 'string' && v.length > 0) return v;
  if (Array.isArray(v) && v.length > 0 && typeof v[0] === 'string') return v[0];
  return null;
}
