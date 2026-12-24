/**
 * @test-kind integration
 * Real:   SyncService, findReplacedCats, CacheService, DrizzleService, MariaDB of the regtest stack with every migration
 *         applied, the parser
 * Faked:  OrdClientService and ElectrsClientService -> `Chain`, blocks in memory that number their cats as cat21-ord does
 *         (by height, then by position in the block), so that a test can replace blocks at will
 * Proves: after blocks were replaced, the table holds exactly the cats of the chain as it is; and whatever cannot be read
 *         for certain, or lies deeper than the checked heights, leaves the table as it was and shows in the sync health
 */
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { asc, sql } from 'drizzle-orm';
import { createConnection } from 'mysql2/promise';
import { stackPort } from 'ordpool-sdk/e2e/stack';

import { CacheService } from '../shared/cache/cache.service';
import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { cats } from '../shared/drizzle/schema/cats';
import type { ElectrsClientService } from './electrs-client.service';
import type { OrdClientService } from './ord-client.service';
import { SyncService } from './sync.service';

const DATABASE = 'cat21_replaced_blocks_spec';
// Root of the regtest stack's MariaDB (docker-compose.consumer-environment.yml).
const SERVER_URL = `mysql://root:ordpool@127.0.0.1:${stackPort('mariadb')}`;

const hex = (n: number) => n.toString(16).padStart(64, '0');

interface Block { hash: string; cats: number[] }

/** A chain of blocks with cats in them; a cat is named by the seed of its mint txid. */
class Chain {
  blocks = new Map<number, Block>();
  tip = 0;
  /** Runs before each cat is answered. */
  beforeCat: () => void = () => {};

  /** Put `cats` into the block at `height`; `fork` tells apart two blocks of one height. */
  set(height: number, fork: number, ...cats: number[]): this {
    this.blocks.set(height, { hash: hex(fork * 1_000_000 + height), cats });
    this.tip = Math.max(this.tip, height);
    return this;
  }

  numbered() {
    return [...this.blocks].sort(([a], [b]) => a - b)
      .flatMap(([height, block]) => block.cats.map((seed) => ({ seed, height, hash: block.hash })))
      .map((cat, number) => ({ ...cat, number }));
  }

  readonly ord = {
    getBlockHeight: jest.fn(async (): Promise<number | 'unknown'> => this.tip),
    getBlockHash: jest.fn(async (height: number): Promise<string> => this.blocks.get(height)?.hash ?? hex(height)),
    getLatestCatNumber: jest.fn(async () => this.numbered().length - 1),
    getCat: jest.fn(async (n: number) => {
      this.beforeCat();
      const cat = this.numbered()[n];
      return cat ? {
        id: `${hex(cat.seed)}i0`, number: n, address: 'bc1p', sat: 1000 + cat.seed, fee: 1000 + cat.seed, height: cat.height,
        block_hash: cat.hash, timestamp: 1_700_000_000 + cat.height, value: 546, weight: 500, size: 200, minted_by: null,
      } : null;
    }),
  };

  readonly electrs = { getTxIo: jest.fn(async (txid: string) => ({ txid, vin: [], vout: [{ value: 546 }] })) };
}

/** Cats 0 to 5: one far below, one at the lowest checked height, four in the newest blocks. */
const start = () => new Chain().set(700, 0, 10).set(900, 0, 11).set(915, 0, 12, 13).set(916, 0, 14).set(918, 0, 15).set(920, 0);

describe('SyncService after blocks were replaced, against a REAL MariaDB', () => {
  let drizzle: DrizzleService;
  let chain: Chain;
  let cache: CacheService;
  let service: SyncService;
  let warned: string[];

  async function onServer(statement: string): Promise<void> {
    const connection = await createConnection(SERVER_URL);
    try { await connection.query(statement); } finally { await connection.end(); }
  }

  const stored = () => drizzle.db
    .select({ number: cats.catNumber, tx: cats.txHash, height: cats.blockHeight, hash: cats.blockHash })
    .from(cats).orderBy(asc(cats.catNumber));
  const onChain = () => chain.numbered().map((c) => ({ number: c.number, tx: hex(c.seed), height: c.height, hash: c.hash }));

  beforeAll(async () => {
    await onServer(`DROP DATABASE IF EXISTS ${DATABASE}`);
    await onServer(`CREATE DATABASE ${DATABASE}`);
    drizzle = new DrizzleService({ getOrThrow: () => `${SERVER_URL}/${DATABASE}` } as unknown as ConfigService);
    await drizzle.onModuleInit();
  }, 60_000);
  afterAll(async () => {
    await drizzle?.onModuleDestroy();
    await onServer(`DROP DATABASE IF EXISTS ${DATABASE}`);
  });

  beforeEach(async () => {
    warned = [];
    jest.spyOn(Logger.prototype, 'warn').mockImplementation((m) => { warned.push(String(m)); });
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    await drizzle.db.execute(sql`DELETE FROM ${cats}`);
    chain = start();
    cache = new CacheService();
    service = new SyncService(drizzle, chain.ord as unknown as OrdClientService, chain.electrs as unknown as ElectrsClientService, cache);
    await service.sync();
    expect(await stored()).toEqual(onChain());
    warned = [];
  });
  afterEach(() => { jest.restoreAllMocks(); });

  const repaired = () => warned.filter((m) => m.includes('were replaced'));

  it('nothing replaced: no cat is read again and nothing is logged', async () => {
    chain.ord.getCat.mockClear();
    await service.sync();
    expect(chain.ord.getCat).not.toHaveBeenCalled();
    expect(repaired()).toEqual([]);
  });

  it.each<[string, (c: Chain) => void, string]>([
    ['the same cats in a new block', (c) => c.set(918, 1, 15), 'height 918 on were replaced: 1 stored cats from #5 on removed, 1 stored anew'],
    ['two cats in the other order', (c) => c.set(915, 1, 13, 12).set(916, 1, 14).set(918, 1, 15), 'height 915 on were replaced: 4 stored cats from #2 on removed, 4 stored anew'],
    ['a cat in a lower block that held none', (c) => c.set(914, 1, 99).set(915, 1, 12, 13).set(916, 1, 14).set(918, 1, 15), 'height 915 on were replaced: 4 stored cats from #2 on removed, 5 stored anew'],
    ['a cat that moved to a later block', (c) => c.set(916, 1).set(917, 1, 14).set(918, 1, 15), 'height 916 on were replaced: 2 stored cats from #4 on removed, 2 stored anew'],
    ['fewer cats', (c) => c.set(915, 1, 12).set(916, 1).set(918, 1), 'height 915 on were replaced: 4 stored cats from #2 on removed, 1 stored anew'],
    ['no cat left in the replaced blocks', (c) => c.set(915, 1).set(916, 1).set(918, 1), 'height 915 on were replaced: 4 stored cats from #2 on removed, 0 stored anew'],
    ['replaced blocks and a new cat on top', (c) => c.set(918, 1, 15).set(921, 1, 16), 'height 918 on were replaced: 1 stored cats from #5 on removed, 2 stored anew'],
    ['all checked heights', (c) => c.set(900, 0, 11).set(901, 1, 98).set(915, 1, 12, 13).set(916, 1, 14).set(918, 1, 15), 'height 915 on were replaced: 4 stored cats from #2 on removed, 5 stored anew'],
  ])('%s: the table is the chain again, after one run and with one log line', async (_name, replace, line) => {
    cache.setCachedCat({ catNumber: 5, txHash: hex(15) } as never);
    replace(chain);
    await service.sync();
    expect(await stored()).toEqual(onChain());
    expect(repaired()).toEqual([expect.stringContaining(line)]);
    expect(cache.getCachedCat(5)).toBeUndefined();
    expect([cache.getTotalCatCount(), cache.getLastSyncedCatNumber()]).toEqual([onChain().length, onChain().length - 1]);
    expect(cache.getProofOfCatWork()).toBe(chain.numbered().reduce((fees, c) => fees + 1000 + c.seed, 0));
    expect(service.getSyncHealth().lastError).toBeNull();

    // The next cat follows on.
    chain.set(930, 1, 50);
    await service.sync();
    expect(await stored()).toEqual(onChain());
  });

  /** One run that must change nothing, and the error code it ends with. */
  async function runLeavesAll(code: string) {
    const before = await stored();
    const success = service.getSyncHealth().lastSuccessAt;
    await service.sync();
    expect(await stored()).toEqual(before);
    expect(service.getSyncHealth()).toMatchObject({ lastError: code, lastSuccessAt: success });
    expect(repaired()).toEqual([]);
  }

  it('replaced deeper than the checked heights: nothing is deleted, and the sync stands still', async () => {
    chain.set(700, 1, 10).set(900, 1, 11).set(915, 1, 13, 12).set(918, 1, 15).set(921, 1, 16);
    await runLeavesAll('reorg-too-deep');
    await runLeavesAll('reorg-too-deep');
  });

  it.each<[string, () => void]>([
    ['a hash that cannot be read', () => chain.ord.getBlockHash.mockImplementation(async (h) => (h === 900 ? 'unknown' : chain.blocks.get(h)?.hash ?? hex(h)))],
    ['a height that cannot be read', () => chain.ord.getBlockHeight.mockResolvedValue('unknown')],
    ['cat21-ord behind the newest stored cat', () => chain.ord.getBlockHeight.mockResolvedValue(917)],
    ['a cat that cannot be read', () => chain.ord.getCat.mockResolvedValue(null)],
    ['cat21-ord down while the cats are read', () => chain.ord.getCat.mockRejectedValue(new Error('socket hang up'))],
    ['fewer cats listed than are unchanged', () => chain.ord.getLatestCatNumber.mockResolvedValue(3)],
  ])('%s: nothing is written, and the next run repairs', async (_name, breakIt) => {
    chain.set(918, 1, 15);
    breakIt();
    await runLeavesAll('ord-unavailable');

    const fresh = new Chain();
    fresh.blocks = chain.blocks;
    fresh.tip = chain.tip;
    Object.assign(chain.ord, fresh.ord);
    await service.sync();
    expect(await stored()).toEqual(onChain());
  });

  it.each([918, 920])('the block at height %i changes while the cats are read: nothing is written, and the next run repairs', async (height) => {
    chain.set(918, 1, 15);
    chain.beforeCat = () => { chain.set(height, 2, ...(height === 918 ? [15] : [])); };
    await runLeavesAll('ord-unavailable');
    chain.beforeCat = () => {};
    await service.sync();
    expect(await stored()).toEqual(onChain());
  });

  it('an insert that fails after the delete: the deleted cats are still there', async () => {
    // Cat #1 is below the replaced ones; its mint tx turns up a second time.
    chain.set(918, 1, 11);
    await runLeavesAll('database-error');
  });

  it('a new cat whose mint tx is stored under another number: the run fails on every try and the health shows it', async () => {
    chain.set(921, 0, 11);
    await runLeavesAll('database-error');
    await runLeavesAll('database-error');
    chain.set(921, 0, 16);
    await service.sync();
    expect(await stored()).toEqual(onChain());
  });

  it('an insert that is stored although its answer is lost: the next run goes on after it', async () => {
    chain.set(921, 0, 16);
    const insert = drizzle.db.insert.bind(drizzle.db);
    jest.spyOn(drizzle.db, 'insert').mockImplementationOnce(((table: typeof cats) => ({
      values: async (rows: (typeof cats.$inferInsert)[]) => {
        await insert(table).values(rows);
        throw new Error('Connection lost');
      },
    })) as never);
    await service.sync();
    expect(service.getSyncHealth().lastError).toBe('database-error');
    expect(await stored()).toEqual(onChain());

    chain.set(922, 0, 17);
    const lastSuccess = service.getSyncHealth().lastSuccessAt;
    await service.sync();
    expect(await stored()).toEqual(onChain());
    expect(service.getSyncHealth().lastSuccessAt).not.toBe(lastSuccess);
  });
});
