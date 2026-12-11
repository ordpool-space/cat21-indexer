/**
 * @test-kind unit
 * Real:   CatsController in a real Nest + Fastify app with main.ts's adapter options (trustProxy '127.0.0.1'), its
 *         ValidationPipe, and the real ThrottlerGuard
 * Faked:  CatsService.searchCatNumbers -> jest.fn() (DI seam)
 * Proves: /api/cats/search/:itemsPerPage/:currentPage answers SEARCH_REQUESTS_PER_MINUTE requests per client IP and
 *         a minute, then 429; another client IP keeps its own budget. With the app's THROTTLER_OPTIONS the bucket is
 *         CF-Connecting-IP when the request comes from the tunnel (loopback peer): two visitors get two budgets, two
 *         addresses of one IPv6 /64 share one, and the header is ignored from any other peer
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { THROTTLER_OPTIONS } from '../shared/throttle-tracker';

import { CatsController, SEARCH_REQUESTS_PER_MINUTE } from './cats.controller';
import { CatsService } from './cats.service';

describe('ThrottlerGuard on GET /api/cats/search/:itemsPerPage/:currentPage', () => {
  let app: INestApplication & NestFastifyApplication;
  const search = jest.fn().mockResolvedValue({ catNumbers: [], total: 0, currentPage: 1, itemsPerPage: 48, facets: {}, categoryTotal: null });

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot(THROTTLER_OPTIONS)],
      controllers: [CatsController],
      providers: [{ provide: CatsService, useValue: { searchCatNumbers: search } }],
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter({ logger: false, trustProxy: '127.0.0.1' }));
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterEach(async () => { await app?.close(); });

  const get = (page: number, ip: string) =>
    app.inject({ method: 'GET', url: `/api/cats/search/48/${page}?category=sub10k`, headers: { 'x-forwarded-for': ip } });

  it(`answers ${SEARCH_REQUESTS_PER_MINUTE} requests from one IP, then 429; another IP still gets 200`, async () => {
    const codes: number[] = [];
    for (let i = 1; i <= SEARCH_REQUESTS_PER_MINUTE + 1; i++) codes.push((await get(i, '203.0.113.7')).statusCode);
    expect(codes.slice(0, SEARCH_REQUESTS_PER_MINUTE).every((c) => c === 200)).toBe(true);
    expect(codes[SEARCH_REQUESTS_PER_MINUTE]).toBe(429);
    expect((await get(1, '203.0.113.8')).statusCode).toBe(200);
    expect(search).toHaveBeenCalledTimes(SEARCH_REQUESTS_PER_MINUTE + 1);
  });

  /** Exhaust one bucket, then ask once more as `next`; returns the 429 count and the status of `next`. */
  async function exhaustThen(first: Record<string, string>, next: Record<string, string>, remoteAddress?: string, nextRemote?: string) {
    let refused = 0;
    for (let i = 1; i <= SEARCH_REQUESTS_PER_MINUTE + 1; i++) {
      const r = await app.inject({ method: 'GET', url: `/api/cats/search/48/${i}`, headers: first, remoteAddress });
      if (r.statusCode === 429) refused++;
    }
    const after = await app.inject({ method: 'GET', url: '/api/cats/search/48/1', headers: next, remoteAddress: nextRemote ?? remoteAddress });
    return { refused, next: after.statusCode };
  }

  it('from the tunnel, two CF-Connecting-IP values are two visitors with two budgets', async () => {
    const r = await exhaustThen({ 'cf-connecting-ip': '198.51.100.20' }, { 'cf-connecting-ip': '198.51.100.21' });
    expect(r).toEqual({ refused: 1, next: 200 });
  });

  it('from the tunnel, CF-Connecting-IP wins over X-Forwarded-For: same visitor, other XFF, still refused', async () => {
    const r = await exhaustThen(
      { 'cf-connecting-ip': '198.51.100.20', 'x-forwarded-for': '10.0.0.1' },
      { 'cf-connecting-ip': '198.51.100.20', 'x-forwarded-for': '10.0.0.2' },
    );
    expect(r).toEqual({ refused: 1, next: 429 });
  });

  it('two addresses of one IPv6 /64 share one budget; another /64 has its own', async () => {
    const same = await exhaustThen({ 'cf-connecting-ip': '2001:db8:1:2::1' }, { 'cf-connecting-ip': '2001:db8:1:2:ffff:0:0:9' });
    expect(same).toEqual({ refused: 1, next: 429 });
    const other = await app.inject({ method: 'GET', url: '/api/cats/search/48/1', headers: { 'cf-connecting-ip': '2001:db8:1:3::1' } });
    expect(other.statusCode).toBe(200);
  });

  it('from a peer that is not the tunnel, CF-Connecting-IP is ignored: a forged header does not open a new budget', async () => {
    const r = await exhaustThen(
      { 'cf-connecting-ip': '198.51.100.30' },
      { 'cf-connecting-ip': '198.51.100.31' },
      '203.0.113.50',
    );
    expect(r).toEqual({ refused: 1, next: 429 });
  });
});
