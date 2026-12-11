/**
 * @test-kind unit
 * Real:   CatsController in a real Nest + Fastify app with main.ts's adapter options (trustProxy '127.0.0.1'), its
 *         ValidationPipe, and the real ThrottlerGuard
 * Faked:  CatsService.searchCatNumbers -> jest.fn() (DI seam)
 * Proves: /api/cats/search/:itemsPerPage/:currentPage answers SEARCH_REQUESTS_PER_MINUTE requests per client IP and
 *         a minute, then 429; another client IP keeps its own budget
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';

import { CatsController, SEARCH_REQUESTS_PER_MINUTE } from './cats.controller';
import { CatsService } from './cats.service';

describe('ThrottlerGuard on GET /api/cats/search/:itemsPerPage/:currentPage', () => {
  let app: INestApplication & NestFastifyApplication;
  const search = jest.fn().mockResolvedValue({ catNumbers: [], total: 0, currentPage: 1, itemsPerPage: 48, facets: {}, categoryTotal: null });

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 30 }])],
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
});
