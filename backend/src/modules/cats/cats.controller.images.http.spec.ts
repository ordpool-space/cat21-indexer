/**
 * @test-kind unit
 * Real:   CatsController's image routes in a real Nest + Fastify app (main.ts's adapter options, ValidationPipe,
 *         NoStoreOnErrorFilter), sharp, ExpiringCache
 * Faked:  CatsService.getCatSvg / getCatByNumber -> jest.fn() (DI seam) answering a small valid SVG;
 *         sharp -> the real sharp behind a call counter
 * Proves: a non-canonical cat number (leading zeros, -0) or any query string answers 308 to the canonical URL with an
 *         edge-cacheable Cache-Control and never reaches the service; a canonical image is rendered once and then
 *         served from memory; concurrent requests share one render; a 404 is never kept, so a cat that syncs later
 *         appears; a non-number stays 400; while text cannot render as glyphs (render fonts missing) image.webp and
 *         social.png answer 503 no-store without rendering or keeping anything, and image.svg still answers
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { THROTTLER_OPTIONS } from '../shared/throttle-tracker';

import { NoStoreOnErrorFilter } from '../shared/no-store-on-error.filter';
import { CatsController } from './cats.controller';
import { CatsService } from './cats.service';

// Whether text renders as glyphs is decided per process from the fonts on disk
// (render-fonts.spec proves that half); here it is the switch a test flips.
jest.mock('../../render-fonts', () => ({ renderFontsReady: jest.fn(async () => true) }));
const fontsReady = (): jest.Mock => jest.requireMock('../../render-fonts').renderFontsReady as jest.Mock;

// sharp itself, wrapped in a call counter, so a test can tell a render from a cache hit.
jest.mock('sharp', () => {
  const real = jest.requireActual('sharp');
  return Object.assign(jest.fn((...args: unknown[]) => real(...args)), real);
});
const sharpCalls = (): number => (require('sharp') as jest.Mock).mock.calls.length;

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="#ff9900"/></svg>';
const IMMUTABLE = 'public, max-age=86400, s-maxage=31536000, immutable';

describe('image routes: canonical URL redirect and in-process cache', () => {
  let app: INestApplication & NestFastifyApplication;
  let getCatSvg: jest.Mock;
  let getCatByNumber: jest.Mock;

  beforeEach(async () => {
    (jest.requireMock('sharp') as jest.Mock).mockClear();
    fontsReady().mockResolvedValue(true);
    getCatSvg = jest.fn().mockResolvedValue(SVG);
    getCatByNumber = jest.fn().mockResolvedValue({ backgroundColors: ['#123456'] });
    const module = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot(THROTTLER_OPTIONS)],
      controllers: [CatsController],
      providers: [{ provide: CatsService, useValue: { getCatSvg, getCatByNumber } }],
    }).compile();
    app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter({ logger: false, trustProxy: '127.0.0.1' }));
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    app.useGlobalFilters(new NoStoreOnErrorFilter(app.get(HttpAdapterHost)));
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterEach(async () => { await app?.close(); });

  const get = (url: string) => app.inject({ method: 'GET', url });

  it.each([
    ['/api/cat/007/image.webp', '/api/cat/7/image.webp'],
    ['/api/cat/-0/image.svg', '/api/cat/0/image.svg'],
    ['/api/cat/7/image.webp?v=2', '/api/cat/7/image.webp'],
    ['/api/cat/7/social.png?utm_source=x', '/api/cat/7/social.png'],
    ['/api/cat/0042/social.png?a=1', '/api/cat/42/social.png'],
  ])('%s answers 308 to %s without touching the service', async (url, location) => {
    const res = await get(url);
    expect(res.statusCode).toBe(308);
    expect(res.headers.location).toBe(location);
    expect(res.headers['cache-control']).toBe(IMMUTABLE);
    expect(getCatSvg).not.toHaveBeenCalled();
    expect(getCatByNumber).not.toHaveBeenCalled();
  });

  it('a non-number is still 400 with no-store', async () => {
    const res = await get('/api/cat/7a/image.webp');
    expect(res.statusCode).toBe(400);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it.each([
    ['image.svg', 'image/svg+xml'],
    ['image.webp', 'image/webp'],
    ['social.png', 'image/png'],
  ])('%s: rendered once, then served from memory with the same bytes', async (file, type) => {
    const first = await get(`/api/cat/7/${file}`);
    const rendersAfterFirst = sharpCalls();
    const second = await get(`/api/cat/7/${file}`);
    expect(first.statusCode).toBe(200);
    expect(first.headers['content-type']).toBe(type);
    expect(first.headers['cache-control']).toBe(IMMUTABLE);
    expect(second.statusCode).toBe(200);
    expect(second.rawPayload.equals(first.rawPayload)).toBe(true);
    expect(getCatSvg).toHaveBeenCalledTimes(1);
    expect(sharpCalls()).toBe(rendersAfterFirst);
  });

  it('social.png reads the cat once for two requests', async () => {
    await get('/api/cat/7/social.png');
    await get('/api/cat/7/social.png');
    expect(getCatByNumber).toHaveBeenCalledTimes(1);
  });

  it('concurrent requests for one thumbnail share one render', async () => {
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => get('/api/cat/9/image.webp')));
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200, 200, 200]);
    expect(getCatSvg).toHaveBeenCalledTimes(1);
    expect(sharpCalls()).toBe(1);
  });

  it('a 404 is not kept: the cat appears once it is synced', async () => {
    getCatSvg.mockResolvedValueOnce(null);
    const missing = await get('/api/cat/11/image.webp');
    expect(missing.statusCode).toBe(404);
    expect(missing.headers['cache-control']).toBe('no-store');
    const synced = await get('/api/cat/11/image.webp');
    expect(synced.statusCode).toBe(200);
    expect(getCatSvg).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['image.webp', 'image/webp'],
    ['social.png', 'image/png'],
  ])('%s while text cannot render as glyphs: 503 no-store, nothing rendered or kept; once fonts are back, 200', async (file, type) => {
    fontsReady().mockResolvedValue(false);
    const refused = await get(`/api/cat/13/${file}`);
    expect(refused.statusCode).toBe(503);
    expect(refused.headers['cache-control']).toBe('no-store');
    expect(sharpCalls()).toBe(0);

    fontsReady().mockResolvedValue(true);
    const served = await get(`/api/cat/13/${file}`);
    expect(served.statusCode).toBe(200);
    expect(served.headers['content-type']).toBe(type);
  });

  it('image.svg needs no fonts on the server (the browser sets the text): 200 while fonts are missing', async () => {
    fontsReady().mockResolvedValue(false);
    expect((await get('/api/cat/13/image.svg')).statusCode).toBe(200);
  });
});
