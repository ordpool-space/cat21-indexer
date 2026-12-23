/**
 * @test-kind unit
 * Real:   Cat21SessionGuard, the SDK's two session texts and their readers (ordpool-sdk/cat21-session),
 *         verifyBip322Signature (ordpool-sdk/cat21-validation); BIP-322 "simple" signatures from the SDK's
 *         signTestBip322Message (ordpool-sdk/testing) with a fixed test key (taproot key path, SIGHASH_DEFAULT)
 * Faked:  nothing
 * Proves: the guard rejects a malformed, expired or over-dated session and a signature that does not verify over
 *         one of the two texts it rebuilds, accepts a valid one and stashes its address; the param decorator returns it
 */
import { UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { hex } from '@scure/base';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildCat21SessionMessage, buildCat21SessionMessageV1 } from 'ordpool-sdk/cat21-session';
import { signTestBip322Message, testTaprootAddress } from 'ordpool-sdk/testing';

import { Cat21SessionAddress, Cat21SessionGuard } from './cat21-session.guard';

/** Fixed test key; the spec holds it, so it can sign for ADDR. */
const SESSION_KEY = hex.decode('07'.repeat(32));
const ADDR = testTaprootAddress(SESSION_KEY);
/** A valid P2TR address whose key the spec does not use to sign. */
const OTHER_ADDR = testTaprootAddress(hex.decode('08'.repeat(32)));

/**
 * BIP-322 "simple" signature over `message` for ADDR, as a wallet returns it.
 * `signTestBip322Message` builds it from the BIP's own recipe (to_spend commits
 * the tagged message hash, to_sign spends it to OP_RETURN), independent of the
 * verifier under test.
 */
function signSession(message: string): string {
  return signTestBip322Message({ privateKey: SESSION_KEY, message });
}

function ctxWith(headers: Record<string, string | string[] | undefined>): {
  ctx: ExecutionContext;
  req: { headers: unknown; cat21SessionAddress?: string };
} {
  const req: { headers: unknown; cat21SessionAddress?: string } = { headers };
  const ctx = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
  return { ctx, req };
}

/** ISO timestamp `msFromNow` in the future (default 1h): inside checkSessionValidity's window, under the SDK cap. */
function futureIso(msFromNow = 60 * 60 * 1000): string {
  return new Date(Date.now() + msFromNow).toISOString();
}

/** Pull the inner factory out of the createParamDecorator so it can be called directly. */
function getAddressFactory(): (data: unknown, ctx: ExecutionContext) => string {
  class Probe {
    // eslint-disable-next-line @typescript-eslint/no-empty-function, @typescript-eslint/no-unused-vars
    handler(@Cat21SessionAddress() _addr: string): void {}
  }
  const meta = Reflect.getMetadata(ROUTE_ARGS_METADATA, Probe, 'handler');
  const key = Object.keys(meta)[0];
  return meta[key].factory as (data: unknown, ctx: ExecutionContext) => string;
}

describe('Cat21SessionGuard', () => {
  let guard: Cat21SessionGuard;

  beforeEach(() => {
    guard = new Cat21SessionGuard();
  });

  it.each([
    ['all three missing', {}],
    ['only address', { 'x-cat21-session-address': ADDR }],
    ['address + validUntil, no signature', { 'x-cat21-session-address': ADDR, 'x-cat21-session-valid-until': futureIso() }],
    ['validUntil + signature, no address', { 'x-cat21-session-valid-until': futureIso(), 'x-cat21-session-signature': 'sig' }],
    ['empty-string address', { 'x-cat21-session-address': '', 'x-cat21-session-valid-until': futureIso(), 'x-cat21-session-signature': 'sig' }],
  ])('rejects with session-headers-missing when %s', (_label, headers) => {
    const { ctx } = ctxWith(headers);
    let thrown: unknown;
    try { guard.canActivate(ctx); } catch (e) { thrown = e; }
    expect(thrown).toBeInstanceOf(UnauthorizedException);
    expect((thrown as UnauthorizedException).getResponse()).toMatchObject({ code: 'session-headers-missing' });
  });

  it('rejects a malformed timestamp before ever touching the signature', () => {
    const { ctx } = ctxWith({
      'x-cat21-session-address': ADDR,
      'x-cat21-session-valid-until': 'not-a-real-date',
      'x-cat21-session-signature': 'sig',
    });
    let thrown: unknown;
    try { guard.canActivate(ctx); } catch (e) { thrown = e; }
    expect((thrown as UnauthorizedException).getResponse()).toMatchObject({ code: 'session-malformed-timestamp' });
  });

  it('rejects an expired session (code carries the validity reason)', () => {
    const { ctx } = ctxWith({
      'x-cat21-session-address': ADDR,
      'x-cat21-session-valid-until': new Date(Date.now() - 1000).toISOString(),
      'x-cat21-session-signature': 'sig',
    });
    let thrown: unknown;
    try { guard.canActivate(ctx); } catch (e) { thrown = e; }
    expect((thrown as UnauthorizedException).getResponse()).toMatchObject({ code: 'session-expired' });
  });

  it('rejects a session dated further out than the SDK cap', () => {
    const { ctx } = ctxWith({
      'x-cat21-session-address': ADDR,
      'x-cat21-session-valid-until': futureIso(1000 * 60 * 60 * 24 * 3650), // ~10 years
      'x-cat21-session-signature': 'sig',
    });
    let thrown: unknown;
    try { guard.canActivate(ctx); } catch (e) { thrown = e; }
    expect((thrown as UnauthorizedException).getResponse()).toMatchObject({ code: 'session-too-far-in-future' });
  });

  // The visitor's clock is off by `offset`: the page dates the session on that clock, the guard reads its own.
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  it.each([
    ['23 h, clock right', 23 * HOUR, 0, null],
    ['23 h, 4 minutes ahead', 23 * HOUR, 4 * MIN, null],
    ['23 h, 6 minutes ahead', 23 * HOUR, 6 * MIN, null],
    ['23 h, 70 minutes ahead', 23 * HOUR, 70 * MIN, 'session-too-far-in-future'],
    ['23 h, a day ahead', 23 * HOUR, 24 * HOUR, 'session-too-far-in-future'],
    ['23 h, a day behind', 23 * HOUR, -24 * HOUR, 'session-expired'],
    ['24 h as the CAT-21 wallet signs it in agent mode, and as browsers keep it, clock right', 24 * HOUR, 0, null],
    ['24 h, 4 minutes ahead', 24 * HOUR, 4 * MIN, null],
    ['24 h, 6 minutes ahead', 24 * HOUR, 6 * MIN, 'session-too-far-in-future'],
  ])('a session signed for %s', (_label, validity, offset, code) => {
    const validUntilIso = futureIso(validity + offset);
    const { ctx, req } = ctxWith({
      'x-cat21-session-address': ADDR,
      'x-cat21-session-valid-until': validUntilIso,
      'x-cat21-session-signature': signSession(`Cat21 session: I control ${ADDR}, valid until ${validUntilIso}`),
    });
    let thrown: unknown = null;
    try { expect(guard.canActivate(ctx)).toBe(true); } catch (e) { thrown = e; }
    expect(thrown === null ? null : ((thrown as UnauthorizedException).getResponse() as { code: string }).code).toBe(code);
    expect(req.cat21SessionAddress).toBe(code === null ? ADDR : undefined);
  });

  it.each([
    ['too far ahead', ADDR, () => futureIso(24 * HOUR + 6 * MIN), 'session-too-far-in-future'],
    ['over', ADDR, () => futureIso(-1000), 'session-expired'],
    ['written without milliseconds', ADDR, () => futureIso().replace(/\.\d{3}Z$/, 'Z'), 'session-malformed-timestamp'],
    ['for an address in capitals', ADDR.toUpperCase(), () => futureIso(), 'session-malformed-address'],
    ['for two words as the address', `${ADDR} ${ADDR}`, () => futureIso(), 'session-not-a-session-message'],
  ])('a rightly signed sign-in text whose session is %s is refused by its values', (_label, address, until, code) => {
    const validUntilIso = until();
    const { ctx, req } = ctxWith({
      'x-cat21-session-address': address,
      'x-cat21-session-valid-until': validUntilIso,
      'x-cat21-session-signature': signSession(buildCat21SessionMessage({ address, validUntilIso })),
    });
    let thrown: unknown;
    try { guard.canActivate(ctx); } catch (e) { thrown = e; }
    expect((thrown as UnauthorizedException).getResponse()).toMatchObject({ code });
    expect(req.cat21SessionAddress).toBeUndefined();
  });

  it.each([
    ['the sign-in text', buildCat21SessionMessage],
    ['the short text', buildCat21SessionMessageV1],
  ])('%s holds for 24 hours and 5 minutes to the millisecond, from the moment it is read', (_label, build) => {
    const end = Date.now() + 40 * HOUR;
    const validUntilIso = new Date(end).toISOString();
    const signature = signSession(build({ address: ADDR, validUntilIso }));
    const answerAt = (now: number): unknown => {
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
      const { ctx } = ctxWith({ 'x-cat21-session-address': ADDR, 'x-cat21-session-valid-until': validUntilIso, 'x-cat21-session-signature': signature });
      try {
        return guard.canActivate(ctx);
      } catch (e) {
        return ((e as UnauthorizedException).getResponse() as { code: string }).code;
      } finally {
        clock.mockRestore();
      }
    };
    const furthest = 24 * HOUR + 5 * MIN;
    expect([end - furthest - 1, end - furthest, end - 1, end].map(answerAt)).toEqual(['session-too-far-in-future', true, true, 'session-expired']);
  });

  it('the page knows every code of a refused session text', () => {
    const page = readFileSync(join(__dirname, '../../../../frontend/src/app/shared/cat21-ask.service.ts'), 'utf8');
    for (const code of ['session-not-a-session-message', 'session-malformed-address', 'session-malformed-timestamp', 'session-expired', 'session-too-far-in-future']) expect(page).toContain(`  | '${code}'`);
    const mapping = readFileSync(join(__dirname, '../../../../frontend/src/app/shared/map-cat21-http-error.ts'), 'utf8');
    expect(mapping).toContain("['session-expired', 'session-too-far-in-future']");
  });

  it('rejects a signature payload the verifier cannot read, surfacing the SDK reason + detail', () => {
    const { ctx, req } = ctxWith({
      'x-cat21-session-address': ADDR,
      'x-cat21-session-valid-until': futureIso(),
      'x-cat21-session-signature': 'sig',
    });
    let thrown: unknown;
    try { guard.canActivate(ctx); } catch (e) { thrown = e; }
    expect(thrown).toBeInstanceOf(UnauthorizedException);
    expect((thrown as UnauthorizedException).getResponse()).toMatchObject({
      code: 'session-malformed-signature',
      detail: expect.stringContaining('base64 decode failed'),
    });
    // a rejected signature must NOT leave an authorized address behind
    expect(req.cat21SessionAddress).toBeUndefined();
  });

  it('rejects a real signature over a different message (the canonical message is rebuilt, not trusted)', () => {
    const validUntilIso = futureIso();
    // Signed by the right key, but for a session that expires an hour later:
    // the guard verifies the message it rebuilds from the headers, so this fails.
    const signature = signSession(buildCat21SessionMessageV1({ address: ADDR, validUntilIso: futureIso(2 * 60 * 60 * 1000) }));
    const { ctx, req } = ctxWith({
      'x-cat21-session-address': ADDR,
      'x-cat21-session-valid-until': validUntilIso,
      'x-cat21-session-signature': signature,
    });
    let thrown: unknown;
    try { guard.canActivate(ctx); } catch (e) { thrown = e; }
    expect((thrown as UnauthorizedException).getResponse()).toMatchObject({
      code: 'session-signature-does-not-verify',
      detail: 'BIP-322 verify rejected: signature-does-not-verify',
    });
    expect(req.cat21SessionAddress).toBeUndefined();
  });

  const V1 = (until: string): string => `Cat21 session: I control ${ADDR}, valid until ${until}`;
  const SIGN_IN = (until: string): string =>
    `Sign in to the CAT-21 orderbook at cat21.space with ${ADDR} until ${until}. Until then this site can create, change and withdraw asks and bids for this address. Only sign this on cat21.space.`;
  it.each([
    ['exactly the short text', V1, true],
    ['the short text with one more space at the end', (until: string) => `${V1(until)} `, false],
    ['the short text with another capital letter', (until: string) => V1(until).replace('Cat21', 'CAT21'), false],
    ['exactly the sign-in text', SIGN_IN, true],
    ['the sign-in text with one more space at the end', (until: string) => `${SIGN_IN(until)} `, false],
    ['the sign-in text on two lines', (until: string) => SIGN_IN(until).replace('. Until', '.\nUntil'), false],
    ['the sign-in text for another site', (until: string) => SIGN_IN(until).replaceAll('cat21.space', 'cat21.example'), false],
    ['the sign-in text without its last sentence', (until: string) => SIGN_IN(until).replace(' Only sign this on cat21.space.', ''), false],
    ['the sign-in text that allows less', (until: string) => SIGN_IN(until).replace('create, change and withdraw', 'withdraw'), false],
    ['both texts in one', (until: string) => `${SIGN_IN(until)} ${V1(until)}`, false],
  ])('a signature over %s', (_label, text, accepted) => {
    // The texts are written out, not built with the SDK: wallets have signed them, and those sessions stay valid.
    const validUntilIso = futureIso();
    const { ctx, req } = ctxWith({
      'x-cat21-session-address': ADDR,
      'x-cat21-session-valid-until': validUntilIso,
      'x-cat21-session-signature': signSession(text(validUntilIso)),
    });
    if (accepted) expect(guard.canActivate(ctx)).toBe(true);
    else expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
    expect(req.cat21SessionAddress).toBe(accepted ? ADDR : undefined);
  });

  it.each([
    ['the sign-in text', buildCat21SessionMessage],
    ['the short text', buildCat21SessionMessageV1],
  ])('rejects a real signature presented for another address: %s', (_label, build) => {
    const validUntilIso = futureIso();
    const signature = signSession(build({ address: OTHER_ADDR, validUntilIso }));
    const { ctx, req } = ctxWith({
      'x-cat21-session-address': OTHER_ADDR,
      'x-cat21-session-valid-until': validUntilIso,
      'x-cat21-session-signature': signature,
    });
    let thrown: unknown;
    try { guard.canActivate(ctx); } catch (e) { thrown = e; }
    expect((thrown as UnauthorizedException).getResponse()).toMatchObject({ code: 'session-signature-does-not-verify' });
    expect(req.cat21SessionAddress).toBeUndefined();
  });

  it('accepts a session signed over the canonical message and stashes the verified address', () => {
    const validUntilIso = futureIso();
    const { ctx, req } = ctxWith({
      'x-cat21-session-address': ADDR,
      'x-cat21-session-valid-until': validUntilIso,
      'x-cat21-session-signature': signSession(buildCat21SessionMessageV1({ address: ADDR, validUntilIso })),
    });
    expect(guard.canActivate(ctx)).toBe(true);
    expect(req.cat21SessionAddress).toBe(ADDR);
  });

  it('reads a header delivered as a string array (fastify multi-value): takes the first element', () => {
    const validUntilIso = futureIso();
    const { ctx, req } = ctxWith({
      'x-cat21-session-address': [ADDR, 'second-ignored'],
      'x-cat21-session-valid-until': validUntilIso,
      'x-cat21-session-signature': signSession(buildCat21SessionMessageV1({ address: ADDR, validUntilIso })),
    });
    expect(guard.canActivate(ctx)).toBe(true);
    expect(req.cat21SessionAddress).toBe(ADDR);
  });
});

describe('@Cat21SessionAddress() param decorator', () => {
  it('returns the address the guard stashed on the request', () => {
    const factory = getAddressFactory();
    const req = { cat21SessionAddress: ADDR };
    const ctx = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
    expect(factory(undefined, ctx)).toBe(ADDR);
  });

  it('throws (internal misuse) when the guard never populated the address', () => {
    const factory = getAddressFactory();
    const req = { headers: {} };
    const ctx = { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
    expect(() => factory(undefined, ctx)).toThrow(/without @UseGuards\(Cat21SessionGuard\)/);
  });
});
