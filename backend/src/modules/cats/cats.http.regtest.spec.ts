/**
 * @test-kind integration
 * Real:   CatsController over HTTP (Nest + Fastify, the ValidationPipe and NoStoreOnErrorFilter of main.ts), CatsService,
 *         CacheService, DrizzleService, MariaDB of the regtest stack with every migration applied, the parser's SVG and
 *         the WebP render
 * Faked:  ConfigService -> a stub answering DATABASE_URL; SyncService -> unused stub (the sync is not under test).
 *         The cats are rows this spec writes: cat #0 as mainnet has it, and two more
 * Proves: what ordpool-sdk and the site read from /api/status, /api/cats/numbers, /api/cat, the cat images, the search, the
 *         random cat and the fee-rate samples: with cats, with an empty database, for an unknown cat, for a filter nothing
 *         matches and for a value the endpoint does not take
 */
import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HttpAdapterHost } from '@nestjs/core';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { sql } from 'drizzle-orm';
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
import { CatsService, SEARCH_QUERY_SLOTS } from './cats.service';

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

    it('GET /api/cat/0: the cat with its traits', async () => {
      const res = await get('/api/cat/0');
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ catNumber: 0, txHash: GENESIS.txHash, laserEyes: 'Red', mintedAt: '2024-01-03T21:04:46.000Z' });
    });

    it.each([['3', 404], ['-1', 404], ['abc', 400]])('GET /api/cat/%s: %i, never cached', async (number, status) => {
      const res = await get(`/api/cat/${number}`);
      expect({ status: res.statusCode, cache: res.headers['cache-control'] }).toEqual({ status, cache: 'no-store' });
    });

    it.each([['?eyes=Red', [2, 1, 0]], ['?eyes=Blue', []]])('GET /api/cats/search/48/1%s: 200 with the cats that match', async (query, catNumbers) => {
      const res = await get(`/api/cats/search/48/1${query}`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ catNumbers, total: catNumbers.length });
    });

    it.each([['?eyes=Red', 200], ['?eyes=Blue', 404], ['?eyes=Pink', 400]])('GET /api/cats/search/random%s: %i, never cached', async (query, status) => {
      const res = await get(`/api/cats/search/random${query}`);
      expect({ status: res.statusCode, cache: res.headers['cache-control'] }).toEqual({ status, cache: 'no-store' });
      if (status === 200) expect([0, 1, 2]).toContain(res.json().catNumber);
    });

    it.each(['48/1?eyes=Pink', '48/abc'])('GET /api/cats/search/%s: 400 for a filter value or a page it does not know', async (rest) => {
      expect((await get(`/api/cats/search/${rest}`)).statusCode).toBe(400);
    });

    it('GET /api/cats/debug/samples-by-feerate: a cat within half a sat/vB, null without one, and no answer for what is no number', async () => {
      const res = await get('/api/cats/debug/samples-by-feerate?rates=232,500,abc');
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([{ feeRate: 232, catNumber: expect.any(Number) }, { feeRate: 500, catNumber: null }]);
      expect((await get('/api/cats/debug/samples-by-feerate')).json()).toEqual([]);
    });

    it('GET /api/cats/debug/samples-by-feerate: names the nearest cat of a rate, in the order asked, and the first 100 rates', async () => {
      const rate = GENESIS.feeRate as number;
      const rates = [500, rate, rate + 0.4, ...Array.from({ length: 197 }, (_, i) => 1000 + i)];
      const res = await get(`/api/cats/debug/samples-by-feerate?rates=${rates.join(',')}`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toHaveLength(100);
      expect(res.json().slice(0, 3)).toEqual([
        { feeRate: 500, catNumber: null }, { feeRate: rate, catNumber: expect.any(Number) }, { feeRate: rate + 0.4, catNumber: expect.any(Number) },
      ]);
    });

    it('the fee-rate samples read one row below and one above each rate, however many cats paid about it', async () => {
      const undo = new Error('undo');
      await expect(app.get(DrizzleService).db.transaction(async (tx) => {
        // 2,000 cats between 50 and 50.4 sat/vB, 0.0002 apart: #1000 paid 50.
        await tx.insert(cats).values(Array.from({ length: 2000 }, (_, i) => (
          { ...GENESIS, catNumber: 1000 + i, txHash: (1000 + i).toString(16).padStart(64, '0'), feeRate: 50 + i * 0.0002 })));
        await tx.execute(sql`FLUSH STATUS`);
        const samples = new CatsService({ db: tx } as never, app.get(CacheService), {} as never);
        expect(await samples.findSamplesByFeeRate([49.9, 50.10005, 50.10015, 50.45])).toEqual([
          { feeRate: 49.9, catNumber: 1000 }, { feeRate: 50.10005, catNumber: 1500 },
          { feeRate: 50.10015, catNumber: 1501 }, { feeRate: 50.45, catNumber: 2999 },
        ]);
        const [read] = (await tx.execute(sql`SHOW SESSION STATUS WHERE Variable_name IN
          ('Handler_read_key', 'Handler_read_next', 'Handler_read_prev', 'Handler_read_rnd_next')`)) as unknown as [{ Variable_name: string; Value: string }[]];
        expect(Object.fromEntries(read.map((r) => [r.Variable_name, Number(r.Value)]))).toEqual(
          { Handler_read_key: 8, Handler_read_next: 0, Handler_read_prev: 0, Handler_read_rnd_next: 0 });
        throw undo;
      })).rejects.toBe(undo);
    });

    it('while three requests with 200 fee rates each run, every other request is answered', async () => {
      const rates = Array.from({ length: 200 }, (_, i) => i + 1).join(',');
      const answers = await Promise.all([
        ...Array.from({ length: 3 }, () => get(`/api/cats/debug/samples-by-feerate?rates=${rates}`)),
        ...Array.from({ length: 20 }, () => get('/api/cats/numbers/2/1')),
      ]);
      expect(answers.map((a) => a.statusCode)).toEqual(Array(23).fill(200));
    });

    it('while many different searches run, at most SEARCH_QUERY_SLOTS connections serve them, and every other request is answered', async () => {
      const db = app.get(DrizzleService).db;
      const running = async () => {
        const [rows] = (await db.execute(sql`SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST
          WHERE DB = ${DATABASE} AND COMMAND = 'Query' AND ID <> CONNECTION_ID()`)) as unknown as [{ n: number }[]];
        return Number(rows[0].n);
      };
      // While the table is locked for writing, every search query that has a connection stands still on it.
      const lock = await createConnection(`${SERVER_URL}/${DATABASE}`);
      await lock.query('LOCK TABLES cats WRITE');
      let searches: ReturnType<typeof get>[] = [];
      try {
        searches = Array.from({ length: 15 }, (_, i) => get(`/api/cats/search/${i + 10}/1?pose=${['Standing', 'Sleeping', 'Pouncing', 'Stalking'][i % 4]}&eyes=${['Red', 'Blue', 'Green'][i % 3]}&background=${i < 12 ? 'Block9' : 'Cyberpunk'}`));
        let seen = 0;
        while (seen < SEARCH_QUERY_SLOTS) seen = await running();
        // A read of another table and one without a table still get their connections, at once.
        for (let i = 0; i < 20; i++) expect(await running()).toBe(SEARCH_QUERY_SLOTS);
      } finally {
        await lock.query('UNLOCK TABLES');
        await lock.end();
      }
      expect((await Promise.all(searches)).map((r) => r.statusCode)).toEqual(Array(15).fill(200));
    });

    it.each(['image.svg', 'image.webp'])('GET /api/cat/abc/%s: 400, never cached', async (file) => {
      const res = await get(`/api/cat/abc/${file}`);
      expect({ status: res.statusCode, cache: res.headers['cache-control'] }).toEqual({ status: 400, cache: 'no-store' });
    });

    it.each(['image.svg', 'image.webp'])('GET /api/cat/3/%s: 404 for a cat nobody minted, never cached', async (file) => {
      const res = await get(`/api/cat/3/${file}`);
      expect(res.statusCode).toBe(404);
      expect(res.headers['cache-control']).toBe('no-store');
    });
  });
});
