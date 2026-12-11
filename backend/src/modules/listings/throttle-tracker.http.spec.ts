/**
 * @test-kind unit
 * Real:   ListingsController in a real Nest + Fastify app with main.ts's adapter options (trustProxy '127.0.0.1') and the real ThrottlerGuard
 * Faked:  ListingsService -> jest.fn() (DI seam), Cat21SessionGuard -> pass-through
 * Proves: the throttler's bucket is the client IP alone: a different Authorization header per request does not open a
 *         fresh bucket, and a client-supplied X-Forwarded-For entry left of the one the proxy appends does not either
 */
import { ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { THROTTLER_OPTIONS } from '../shared/throttle-tracker';

import { Cat21SessionGuard } from '../shared/cat21-session.guard';
import { ListingsController } from './listings.controller';
import { ListingsService } from './listings.service';

describe('ThrottlerGuard on POST /api/v1/listings: one bucket per client IP', () => {
  let app: INestApplication & NestFastifyApplication;

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot(THROTTLER_OPTIONS)],
      controllers: [ListingsController],
      providers: [{ provide: ListingsService, useValue: { create: jest.fn().mockResolvedValue({ id: 'x' }) } }],
    })
      .overrideGuard(Cat21SessionGuard)
      .useValue({ canActivate: (ctx: ExecutionContext) => { ctx.switchToHttp().getRequest().cat21SessionAddress = 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxq7pkrz9'; return true; } })
      .compile();
    // The adapter options main.ts uses in production.
    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter({ logger: false, trustProxy: '127.0.0.1' }));
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterEach(async () => { await app?.close(); });

  const body = {
    catNumber: 42, cats: [42], network: 'mainnet', askSats: 21_000,
    payTo: 'bc1qz69ej270c3q9qvgt822t6pm3zdksk2x35j2jlm',
    catTxid: 'ab49227cce490e2137872f7d08924187ee4f4bc7e8b3bda7ac63d7bba1d897df', catVout: 0,
    ordinalsAddress: 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxq7pkrz9',
  };

  async function statuses(headersFor: (i: number) => Record<string, string>): Promise<number[]> {
    const out: number[] = [];
    for (let i = 0; i < 6; i++) {
      out.push((await app.inject({ method: 'POST', url: '/api/v1/listings', payload: body, headers: headersFor(i) })).statusCode);
    }
    return out;
  }

  it('a different Authorization: Bearer per request shares the bucket: the 6th is 429', async () => {
    expect(await statuses((i) => ({ authorization: `Bearer token-${i}` }))).toEqual([201, 201, 201, 201, 201, 429]);
  });

  it('a forged X-Forwarded-For entry left of the proxy-appended client IP shares the bucket: the 6th is 429', async () => {
    // Cloudflare appends the connecting IP to any X-Forwarded-For the client sent; cloudflared connects from 127.0.0.1.
    expect(await statuses((i) => ({ 'x-forwarded-for': `10.0.0.${i}, 203.0.113.7` }))).toEqual([201, 201, 201, 201, 201, 429]);
  });

  it('two client IPs as the proxy reports them get two buckets (the control: the tracker is the IP)', async () => {
    await statuses(() => ({ 'x-forwarded-for': '203.0.113.7' }));
    const other = await app.inject({ method: 'POST', url: '/api/v1/listings', payload: body, headers: { 'x-forwarded-for': '203.0.113.8' } });
    expect(other.statusCode).toBe(201);
  });
});
