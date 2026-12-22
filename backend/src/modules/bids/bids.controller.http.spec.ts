/**
 * @test-kind unit
 * Real:   BidsController in a real Nest + Fastify app with the real ValidationPipe, ThrottlerModule and NoStoreOnErrorFilter
 * Faked:  BidsService -> jest.fn() methods (hand-written; a sibling module of the controller)
 * Proves: every error path of the bids routes (validation 400, service throw, throttler 429, 500) answers Cache-Control: no-store
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { THROTTLER_OPTIONS } from '../shared/throttle-tracker';

import { Cat21SessionGuard } from '../shared/cat21-session.guard';
import { NoStoreOnErrorFilter } from '../shared/no-store-on-error.filter';
import { BidsController } from './bids.controller';
import { BidsService } from './bids.service';

/**
 * The POST route is session-guarded. These error-path tests are not about auth,
 * so the guard is stubbed to pass and to set the session address the
 * `@Cat21SessionAddress()` param reads — defaulting to the body's buyer address
 * so the controller's match passes, but overridable per request via the
 * `x-test-session-address` header so one test can exercise the 403 mismatch.
 */
const BODY_BUYER_ORDINALS = 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxq7pkrz9';
const stubSessionGuard = {
  canActivate: (ctx: import('@nestjs/common').ExecutionContext): boolean => {
    const req = ctx.switchToHttp().getRequest<{ headers: Record<string, string>; cat21SessionAddress?: string }>();
    req.cat21SessionAddress = req.headers['x-test-session-address'] ?? BODY_BUYER_ORDINALS;
    return true;
  },
};

/**
 * Mirror of `asks.controller.http.spec.ts` — proves the
 * NoStoreOnErrorFilter fires on every error path the bids controller
 * exposes (validation, service throw, throttler, 500). Uses a fresh
 * app per test because ThrottlerModule holds per-IP counters in
 * memory that would otherwise leak state between `it` blocks.
 */
describe('BidsController — error responses carry Cache-Control: no-store over HTTP', () => {

  let app: INestApplication & NestFastifyApplication;
  let mockCreate: jest.Mock;
  let mockFindByOutpoint: jest.Mock;

  beforeEach(async () => {
    mockCreate = jest.fn();
    mockFindByOutpoint = jest.fn().mockResolvedValue([]);
    const module = await Test.createTestingModule({
      imports: [
        ThrottlerModule.forRoot(THROTTLER_OPTIONS),
      ],
      controllers: [BidsController],
      providers: [
        {
          provide: BidsService,
          useValue: {
            create: mockCreate,
            findByOutpoint: mockFindByOutpoint,
            findPaginated: jest.fn(),
            cancelByOutpointAndBuyer: jest.fn(),
          },
        },
      ],
    })
      .overrideGuard(Cat21SessionGuard)
      .useValue(stubSessionGuard)
      .compile();

    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter({ logger: false }));
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new NoStoreOnErrorFilter(app.get(HttpAdapterHost)));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterEach(async () => {
    await app?.close();
  });

  const validDtoBody = () => ({
    network: 'mainnet',
    catTxid: 'ab49227cce490e2137872f7d08924187ee4f4bc7e8b3bda7ac63d7bba1d897df',
    catVout: 0,
    cats: [42],
    headlineCatNumber: 42,
    bidSats: 21_000,
    buyerOrdinalsAddress: 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxq7pkrz9',
    buyerPaymentAddress: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8zeqchgx',
    sellerPaymentAddress: 'bc1qz69ej270c3q9qvgt822t6pm3zdksk2x35j2jlm',
    psbtBase64: 'cHNidP8BAP0Y',
  });

  it.each([
    ['a txid that is no txid', 'abc/0'],
    ['an uppercase txid', `${'AB'.repeat(32)}/0`],
    ['a negative vout', `${'ab'.repeat(32)}/-1`],
    ['a vout that is no number', `${'ab'.repeat(32)}/x`],
  ])('400 for the bids on %s, not an empty list', async (_what, path) => {
    const res = await app.inject({ method: 'GET', url: `/api/v1/bids/outpoint/${path}` });
    expect(res.statusCode).toBe(400);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(mockFindByOutpoint).not.toHaveBeenCalled();
  });

  it('200 with an empty list for a valid outpoint nobody bid on', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/v1/bids/outpoint/${'ab'.repeat(32)}/0` });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual([]);
  });

  it('400 from ValidationPipe (missing required field) carries no-store', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/bids',
      payload: { network: 'mainnet' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('400 from a service-thrown BadRequestException carries no-store', async () => {
    const { BadRequestException } = await import('@nestjs/common');
    mockCreate.mockRejectedValue(new BadRequestException({ code: 'cats-bundle-drift', detail: 'stale' }));

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/bids',
      payload: validDtoBody(),
    });
    expect(res.statusCode).toBe(400);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(res.body)).toMatchObject({ code: 'cats-bundle-drift' });
  });

  it('403 when the session address does not match buyerOrdinalsAddress carries no-store', async () => {
    // Session token proves control of a different address than the bid is
    // filed under: the overwrite-a-rival's-bid vector, rejected before create.
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/bids',
      headers: { 'x-test-session-address': 'bc1qz69ej270c3q9qvgt822t6pm3zdksk2x35j2jlm' },
      payload: validDtoBody(),
    });
    expect(res.statusCode).toBe(403);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(res.body)).toMatchObject({ code: 'session-address-mismatch' });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('429 from ThrottlerGuard (6th request within window) carries no-store', async () => {
    mockCreate.mockResolvedValue({
      id: 'x',
      network: 'mainnet',
      catTxid: '',
      catVout: 0,
      cats: [42],
      headlineCatNumber: 42,
      bidSats: 21_000,
      buyerOrdinalsAddress: '',
      buyerPaymentAddress: '',
      sellerPaymentAddress: '',
      psbtBase64: '',
      createdAt: '',
    });

    for (let i = 0; i < 5; i++) {
      const ok = await app.inject({ method: 'POST', url: '/api/v1/bids', payload: validDtoBody() });
      expect(ok.statusCode).toBe(201);
      expect(ok.headers['cache-control']).toBe('no-store');
    }
    const throttled = await app.inject({ method: 'POST', url: '/api/v1/bids', payload: validDtoBody() });
    expect(throttled.statusCode).toBe(429);
    expect(throttled.headers['cache-control']).toBe('no-store');
  });

  it('500 from an unexpected non-HttpException carries no-store', async () => {
    mockCreate.mockRejectedValue(new Error('boom'));

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/bids',
      payload: validDtoBody(),
    });
    expect(res.statusCode).toBe(500);
    expect(res.headers['cache-control']).toBe('no-store');
  });
});
