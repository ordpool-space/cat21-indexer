/**
 * @test-kind unit
 * Real:   AsksController and BidsController in a real Nest + Fastify app with the real ThrottlerGuard, FixedWindowStorage and
 *         Cat21SessionGuard
 * Faked:  AsksService, BidsService -> jest.fn() (DI seam); no request gets that far
 * Proves: on every route that needs a session, requests with a refused session use up the visitor's budget like any other,
 *         and another visitor keeps their own
 */
import { ValidationPipe } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';

import { AsksController } from '../asks/asks.controller';
import { AsksService } from '../asks/asks.service';
import { BidsController } from '../bids/bids.controller';
import { BidsService } from '../bids/bids.service';
import { FixedWindowStorage } from './fixed-window-storage';
import { THROTTLER_OPTIONS } from './throttle-tracker';

describe('routes that need a session count every request', () => {
  let app: NestFastifyApplication;
  const services = { create: jest.fn(), cancelByCatNumberIfOwnedBy: jest.fn(), cancelByOutpointIfOwnedBy: jest.fn() };

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot({ ...THROTTLER_OPTIONS, storage: new FixedWindowStorage() })],
      controllers: [AsksController, BidsController],
      providers: [AsksService, BidsService].map((provide) => ({ provide, useValue: services })),
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter({ logger: false, trustProxy: '127.0.0.1' }));
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterEach(async () => { await app?.close(); });

  it.each([
    ['POST', '/api/v1/asks', 5],
    ['POST', '/api/v1/bids', 5],
    ['DELETE', '/api/v1/asks/cat/42', 30],
    ['DELETE', `/api/v1/bids/outpoint/${'ab'.repeat(32)}/0`, 30],
  ] as const)('%s %s answers 401 up to %i times a minute, then 429', async (method, url, limit) => {
    const ask = async (visitor: string) =>
      (await app.inject({
        method, url,
        headers: {
          'cf-connecting-ip': visitor,
          'x-cat21-session-address': 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxq7pkrz9',
          'x-cat21-session-valid-until': new Date(Date.now() + 3_600_000).toISOString(),
          'x-cat21-session-signature': Buffer.alloc(66, 1).toString('base64'),
        },
      })).statusCode;
    const answers: number[] = [];
    for (let i = 0; i <= limit; i++) answers.push(await ask('203.0.113.7'));
    expect(answers).toEqual([...Array<number>(limit).fill(401), 429]);
    expect(await ask('203.0.113.8')).toBe(401);
    expect(Object.values(services).flatMap((s) => s.mock.calls)).toEqual([]);
  });
});
