/**
 * @test-kind integration
 * Real:   CatsController over HTTP (Nest + Fastify, the ValidationPipe and NoStoreOnErrorFilter of main.ts), CatsService,
 *         CacheService, DrizzleService, MariaDB of the regtest stack with every migration applied, the parser's SVG and
 *         the WebP render
 * Faked:  ConfigService -> a stub answering DATABASE_URL; SyncService -> unused stub (the sync is not under test).
 *         The cats are rows this spec writes: cat #0 as mainnet has it, and two more
 * Proves: what ordpool-sdk and the site read from /api/status, /api/cats/numbers and the cat images: with cats, with an
 *         empty database, for an unknown cat and for a page size that is too large or no number
 */
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpAdapterHost } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { createConnection } from 'mysql2/promise';
import { Cat21ParserService } from 'ordpool-parser';
import { stackPort } from 'ordpool-sdk/e2e/stack';
import * as sharp from 'sharp';

import { CacheService } from '../shared/cache/cache.service';
import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { cats } from '../shared/drizzle/schema/cats';
import { NoStoreOnErrorFilter } from '../shared/no-store-on-error.filter';
import { THROTTLER_OPTIONS } from '../shared/throttle-tracker';
import { SyncService } from '../sync/sync.service';
import { GENESIS_ROW } from './__fixtures__/genesis-cat';
import { CatsController } from './cats.controller';
import { CatsService } from './cats.service';

// A database of its own: "no cats at all" cannot be shown in the one the other specs share.
const DATABASE = 'cat21_http_spec';
// Root of the regtest stack's MariaDB (docker-compose.consumer-environment.yml).
const SERVER_URL = `mysql://root:ordpool@127.0.0.1:${stackPort('mariadb')}`;

const { id: _id, ...GENESIS } = GENESIS_ROW;
const ROWS = [0, 1, 2].map((catNumber) => ({
  ...GENESIS,
  catNumber,
  txHash: catNumber === 0 ? GENESIS.txHash : String(catNumber).repeat(64),
}));

async function onServer(...statements: string[]): Promise<void> {
  const connection = await createConnection(SERVER_URL);
  try {
    for (const statement of statements) await connection.query(statement);
  } finally {
    await connection.end();
  }
}

/** The app as main.ts builds it, with a cache that has read nothing yet. */
async function startApp(): Promise<NestFastifyApplication> {
  const module = await Test.createTestingModule({
    imports: [ThrottlerModule.forRoot(THROTTLER_OPTIONS)],
    controllers: [CatsController],
    providers: [
      CatsService,
      CacheService,
      DrizzleService,
      { provide: ConfigService, useValue: { getOrThrow: () => `${SERVER_URL}/${DATABASE}`, get: () => undefined } },
      { provide: SyncService, useValue: {} },
    ],
  }).compile();
  const app = module.createNestApplication<NestFastifyApplication>(new FastifyAdapter({ logger: false }));
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new NoStoreOnErrorFilter(app.get(HttpAdapterHost)));
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

describe('the cat endpoints over HTTP against a REAL MariaDB (no mock)', () => {
  let app: NestFastifyApplication;
  const get = (url: string) => app.inject({ method: 'GET', url });

  beforeAll(() => onServer(`DROP DATABASE IF EXISTS ${DATABASE}`, `CREATE DATABASE ${DATABASE}`));
  afterAll(() => onServer(`DROP DATABASE IF EXISTS ${DATABASE}`));

  describe('with an empty database', () => {
    beforeAll(async () => { app = await startApp(); }, 60_000);
    afterAll(() => app?.close());

    it('GET /api/status: no cats, and -1 as the last cat number', async () => {
      const res = await get('/api/status');
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ totalCats: 0, lastSyncedCatNumber: -1, proofOfCatWork: 0 });
    });

    it.each(['', '?sort=rarity'])('GET /api/cats/numbers/48/1%s: an empty page', async (sort) => {
      const res = await get(`/api/cats/numbers/48/1${sort}`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ catNumbers: [], total: 0, currentPage: 1, itemsPerPage: 48 });
    });
  });

  describe('with cats', () => {
    beforeAll(async () => {
      app = await startApp();
      await app.get(DrizzleService).db.insert(cats).values(ROWS);
    }, 60_000);
    afterAll(() => app?.close());

    it('GET /api/status: their count, the last number and the fees they paid', async () => {
      const res = await get('/api/status');
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ totalCats: 3, lastSyncedCatNumber: 2, proofOfCatWork: 3 * GENESIS.fee });
    });

    it('GET /api/cats/numbers/2/1: the newest cats first', async () => {
      const res = await get('/api/cats/numbers/2/1');
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ catNumbers: [2, 1], total: 3, currentPage: 1, itemsPerPage: 2 });
    });

    it.each([['101', 100], ['0', 1], ['-5', 1]])('GET /api/cats/numbers/%s/1: a size out of range is answered with %i', async (size, used) => {
      const res = await get(`/api/cats/numbers/${size}/1`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ itemsPerPage: used, total: 3 });
    });

    it('GET /api/cats/numbers/abc/1: 400, never cached', async () => {
      const res = await get('/api/cats/numbers/abc/1');
      expect(res.statusCode).toBe(400);
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it('GET /api/cat/0/image.svg: the parser\'s own image', async () => {
      const res = await get('/api/cat/0/image.svg');
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('image/svg+xml');
      expect(res.body).toBe(Cat21ParserService.parse({
        txid: GENESIS.txHash, locktime: 21, weight: GENESIS.weight, fee: GENESIS.fee, status: { block_hash: GENESIS.blockHash },
      })?.getImage());
    });

    it('GET /api/cat/0/image.webp: a WebP of 440 by 440 px', async () => {
      const res = await get('/api/cat/0/image.webp');
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('image/webp');
      expect(await sharp(res.rawPayload).metadata()).toMatchObject({ format: 'webp', width: 440, height: 440 });
    });

    it.each(['image.svg', 'image.webp'])('GET /api/cat/3/%s: 404 for a cat nobody minted, never cached', async (file) => {
      const res = await get(`/api/cat/3/${file}`);
      expect(res.statusCode).toBe(404);
      expect(res.headers['cache-control']).toBe('no-store');
    });
  });
});
