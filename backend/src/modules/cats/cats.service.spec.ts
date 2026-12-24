/**
 * @test-kind unit
 * Real:   CatsService, CacheService
 * Faked:  Drizzle db -> chainable jest.fn() query builder returning GENESIS_ROW (cats/__fixtures__/genesis-cat)
 *         SyncService.getSyncHealth -> hand-written object
 * Proves: health (extendedHealth also reports imageText and degrades on "boxes"), status, single-cat, paginated, SVG, facet and sample reads map rows to DTOs and go through the cache
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import type { SQL } from 'drizzle-orm';
import { MySqlDialect } from 'drizzle-orm/mysql-core';
import { drizzle as mysqlDrizzle } from 'drizzle-orm/mysql2';
import { cats } from '../shared/drizzle/schema/cats';
import { CacheService } from '../shared/cache/cache.service';
import { CatsService } from './cats.service';
import { GENESIS_ROW, GENESIS_DTO } from './__fixtures__/genesis-cat';

// Whether cat images render their text is decided per process from the fonts
// on disk (render-fonts.spec proves that half); here it is a switch per test.
jest.mock('../../render-fonts', () => ({ renderFontsReady: jest.fn(async () => true) }));
const renderFontsReady = (): jest.Mock => jest.requireMock('../../render-fonts').renderFontsReady as jest.Mock;

function createMockDrizzle(overrides: Record<string, any> = {}) {
  const chainable = {
    select: jest.fn().mockReturnThis(),
    from: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    offset: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue([[{ '1': 1 }], []]),
    ...overrides,
  };
  return { db: chainable };
}

function createMockSync(overrides: Partial<{ lastSuccessAt: Date | null; lastErrorAt: Date | null; lastError: string | null }> = {}) {
  return {
    getSyncHealth: () => ({
      lastSuccessAt: null,
      lastErrorAt: null,
      lastError: null,
      ...overrides,
    }),
  };
}

describe('CatsService', () => {
  describe('getHealth', () => {
    it('should return status ok with uptime', () => {
      const drizzle = createMockDrizzle();
      const service = new CatsService(drizzle as any, new CacheService(), createMockSync() as any);

      const result = service.getHealth();
      expect(result.status).toBe('ok');
      expect(result.uptimeSec).toBeGreaterThanOrEqual(0);
      // `version` is `npm_package_version ?? '0.1.0'` — always a defined string,
      // so `toBeDefined()` couldn't fail on a value regression (empty / garbage /
      // non-semver). Pin the real contract (a semver string) without coupling to
      // the exact number, which would churn on every bump.
      expect(result.version).toMatch(/^\d+\.\d+\.\d+/);
      expect(result.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      // Null in a checkout; the build workflow writes the commit (build-commit.spec.ts).
      expect(result.commit).toBeNull();
    });
  });

  describe('getStatus', () => {
    it('should return totalCats, lastSyncedCatNumber, and proofOfCatWork', async () => {
      const drizzle = createMockDrizzle({
        from: jest.fn().mockResolvedValue([{ totalCats: 63732, lastSyncedCatNumber: 63731, proofOfCatWork: '5234876543' }]),
      });
      const service = new CatsService(drizzle as any, new CacheService(), createMockSync() as any);

      const result = await service.getStatus();
      expect(result).toEqual({ totalCats: 63732, lastSyncedCatNumber: 63731, proofOfCatWork: 5234876543 });
    });

    it('should return -1 and 0 when no cats exist', async () => {
      const drizzle = createMockDrizzle({
        from: jest.fn().mockResolvedValue([{ totalCats: 0, lastSyncedCatNumber: null, proofOfCatWork: null }]),
      });
      const service = new CatsService(drizzle as any, new CacheService(), createMockSync() as any);

      const result = await service.getStatus();
      expect(result).toEqual({ totalCats: 0, lastSyncedCatNumber: -1, proofOfCatWork: 0 });
    });
  });

  // Tests below prime the cache via cache.setTotals(...) so
  // ensureTotalsPrimed() short-circuits and the mock chain only has to
  // satisfy the actual cat lookup query.
  function primedCache(): CacheService {
    const cache = new CacheService();
    cache.setTotals(63749, 63748);
    return cache;
  }

  describe('getCatByNumber', () => {
    it('should return null when cat not found', async () => {
      const drizzle = createMockDrizzle({
        where: jest.fn().mockResolvedValue([]),
      });
      const service = new CatsService(drizzle as any, primedCache(), createMockSync() as any);

      const result = await service.getCatByNumber(999999);
      expect(result).toBeNull();
    });

    it('should map DB row to DTO', async () => {
      const drizzle = createMockDrizzle({
        where: jest.fn().mockResolvedValue([GENESIS_ROW]),
      });
      const service = new CatsService(drizzle as any, primedCache(), createMockSync() as any);

      const result = await service.getCatByNumber(0);
      expect(result).not.toBeNull();
      expect(result!.catNumber).toBe(0);
      expect(result!.txHash).toBe(GENESIS_ROW.txHash);
      expect(result!.mintedAt).toBe('2024-01-03T21:04:46.000Z');
      expect(result!.genesis).toBe(true);
    });
  });

  describe('getCatByTxHash', () => {
    it('should return null when cat not found', async () => {
      const drizzle = createMockDrizzle({
        where: jest.fn().mockResolvedValue([]),
      });
      const service = new CatsService(drizzle as any, primedCache(), createMockSync() as any);

      const result = await service.getCatByTxHash('0'.repeat(64));
      expect(result).toBeNull();
    });

    it('should return DTO when cat found', async () => {
      const drizzle = createMockDrizzle({
        where: jest.fn().mockResolvedValue([GENESIS_ROW]),
      });
      const service = new CatsService(drizzle as any, primedCache(), createMockSync() as any);

      const result = await service.getCatByTxHash(GENESIS_ROW.txHash);
      expect(result).not.toBeNull();
      expect(result!.catNumber).toBe(0);
      expect(result!.blockHash).toBe(GENESIS_ROW.blockHash);
    });
  });

  describe('getCats', () => {
    it('should prime totals and batch-fetch missing cats from DB', async () => {
      const cache = new CacheService();
      cache.setTotals(1, 0); // pre-primed, so getCats skips prime query

      const drizzle = createMockDrizzle({
        where: jest.fn().mockResolvedValue([GENESIS_ROW]), // the IN-query returns genesis
      });
      const service = new CatsService(drizzle as any, cache, createMockSync() as any);

      const result = await service.getCats(12, 1);
      expect(result.total).toBe(1);
      expect(result.currentPage).toBe(1);
      expect(result.itemsPerPage).toBe(12);
      expect(result.cats).toHaveLength(1);
      expect(result.cats[0].catNumber).toBe(0);
      expect(cache.getCachedCat(0)).toBeDefined();
    });

    it('should prime totals via COUNT+MAX when cache is cold', async () => {
      const cache = new CacheService();
      // Cache is cold (lastSyncedCatNumber = -1)

      // First .from() call = prime query (resolves), second .from() call = IN-query (needs to chain).
      const drizzle = createMockDrizzle();
      let callCount = 0;
      drizzle.db.from = jest.fn(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.resolve([{ totalCats: 1, lastSyncedCatNumber: 0 }]);
        }
        // second call: return chainable so .where() works
        return drizzle.db;
      }) as any;
      drizzle.db.where = jest.fn().mockResolvedValue([GENESIS_ROW]);

      const service = new CatsService(drizzle as any, cache, createMockSync() as any);

      const result = await service.getCats(12, 1);
      expect(result.total).toBe(1);
      expect(cache.getLastSyncedCatNumber()).toBe(0); // primed
    });

    it('requests that arrive together before the totals are known share one totals query, and a failed one is asked again', async () => {
      const cache = new CacheService();
      const drizzle = createMockDrizzle();
      const from = jest.fn()
        .mockRejectedValueOnce(new Error('db down'))
        .mockResolvedValue([{ totalCats: 63_795, lastSyncedCatNumber: 63_794, proofOfCatWork: '1' }]);
      drizzle.db.from = from as any;
      const service = new CatsService(drizzle as any, cache, createMockSync() as any);
      const pastTheEnd = () => service.getCats(12, 9_999); // no cats on that page, so the totals are its only query

      const failed = await Promise.allSettled([pastTheEnd(), pastTheEnd()]);
      expect(failed.map((r) => r.status)).toEqual(['rejected', 'rejected']);
      expect(from).toHaveBeenCalledTimes(1);

      const answers = await Promise.all([pastTheEnd(), pastTheEnd(), pastTheEnd()]);
      expect(answers.map((a) => a.total)).toEqual([63_795, 63_795, 63_795]);
      expect(from).toHaveBeenCalledTimes(2);
    });

    it('a single cat in the cache does not stand in for the totals', async () => {
      const cache = new CacheService();
      cache.setCachedCat({ ...GENESIS_DTO });
      const drizzle = createMockDrizzle();
      drizzle.db.from = jest.fn().mockResolvedValue([{ totalCats: 63_795, lastSyncedCatNumber: 63_794, proofOfCatWork: '1' }]) as any;
      const service = new CatsService(drizzle as any, cache, createMockSync() as any);
      expect((await service.getCats(12, 9_999)).total).toBe(63_795);
    });

    it('should skip DB fetch when all cats already cached', async () => {
      const cache = new CacheService();
      cache.setTotals(1, 0);
      cache.setCachedCat({ ...GENESIS_DTO }); // genesis already in cache

      const whereMock = jest.fn();
      const drizzle = createMockDrizzle({ where: whereMock });
      const service = new CatsService(drizzle as any, cache, createMockSync() as any);

      const result = await service.getCats(12, 1);
      expect(result.cats).toHaveLength(1);
      expect(whereMock).not.toHaveBeenCalled(); // zero DB queries (no IN lookup needed)
    });
  });

  describe('getCatSvg', () => {
    it('should return null when cat not found', async () => {
      const drizzle = createMockDrizzle({
        where: jest.fn().mockResolvedValue([]),
      });
      const service = new CatsService(drizzle as any, new CacheService(), createMockSync() as any);

      const result = await service.getCatSvg(999999, GENESIS_ROW.blockHash);
      expect(result).toBeNull();
    });

    it('should return SVG string for existing cat', async () => {
      const drizzle = createMockDrizzle({
        where: jest.fn().mockResolvedValue([{
          txHash: GENESIS_ROW.txHash,
          weight: GENESIS_ROW.weight,
          fee: GENESIS_ROW.fee,
          blockHash: GENESIS_ROW.blockHash,
        }]),
      });
      const service = new CatsService(drizzle as any, new CacheService(), createMockSync() as any);

      const result = await service.getCatSvg(0, GENESIS_ROW.blockHash);
      expect(result).not.toBeNull();
      expect(result).toContain('<svg');
    });

    it('asks for the cat by its number and its block', async () => {
      const where = jest.fn().mockResolvedValue([]);
      const service = new CatsService(createMockDrizzle({ where }) as any, new CacheService(), createMockSync() as any);

      await service.getCatSvg(7, 'ab'.repeat(32));
      const asked = new MySqlDialect().sqlToQuery(where.mock.calls[0][0] as SQL);
      expect(asked).toEqual(expect.objectContaining({
        sql: '(`cats`.`cat_number` = ? and `cats`.`block_hash` = ?)',
        params: [7, 'ab'.repeat(32)],
      }));
    });
  });

  describe('a read that is on its way while stored cats are replaced', () => {
    const before = { ...GENESIS_ROW, catNumber: 101, txHash: 'a1'.repeat(32), blockHash: 'b1'.repeat(32) };
    const after = { ...before, txHash: 'a2'.repeat(32), blockHash: 'b2'.repeat(32) };

    /** A service whose first cat query answers when `answer` is called; the next ones answer `after`. */
    function withHeldQuery() {
      let answer!: (rows: unknown[]) => void;
      const where = jest.fn()
        .mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }))
        .mockResolvedValue([after]);
      const cache = new CacheService();
      cache.setTotals(102, 101);
      const service = new CatsService(createMockDrizzle({ where }) as any, cache, createMockSync() as any);
      return { service, cache, where, answer: (rows: unknown[]) => answer(rows) };
    }

    it.each([
      ['getCatByNumber', (s: CatsService) => s.getCatByNumber(101)],
      ['getCatByTxHash', (s: CatsService) => s.getCatByTxHash(before.txHash)],
      ['getCats', (s: CatsService) => s.getCats(1, 1)],
    ])('%s: the next request reads the cat again and the totals stay', async (_name, read) => {
      const { service, cache, where, answer } = withHeldQuery();
      const held = read(service);
      await new Promise((resolve) => setImmediate(resolve));
      expect(where).toHaveBeenCalledTimes(1);

      cache.onCatsReplaced(100, 100);
      answer([before]);
      await held;

      expect([cache.getLastSyncedCatNumber(), cache.getTotalCatCount()]).toEqual([100, 101]);
      expect(await service.getCatByNumber(101)).toEqual(expect.objectContaining({ blockHash: after.blockHash }));
      expect(where).toHaveBeenCalledTimes(2);
    });

    it('nothing replaced: the answer is kept', async () => {
      const { service, where, answer } = withHeldQuery();
      const held = service.getCatByNumber(101);
      await new Promise((resolve) => setImmediate(resolve));
      answer([before]);
      await held;

      expect(await service.getCatByNumber(101)).toEqual(expect.objectContaining({ blockHash: before.blockHash }));
      expect(where).toHaveBeenCalledTimes(1);
    });

    it('the totals of the replacement stay', async () => {
      let answer!: (rows: unknown[]) => void;
      const cache = new CacheService();
      const from = jest.fn().mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
      const service = new CatsService(createMockDrizzle({ from }) as any, cache, createMockSync() as any);
      const status = service.getStatus();
      await new Promise((resolve) => setImmediate(resolve));

      cache.onCatsReplaced(100, 100);
      cache.setProofOfCatWork(7);
      answer([{ totalCats: 102, lastSyncedCatNumber: 101, proofOfCatWork: '9' }]);

      expect(await status).toEqual({ totalCats: 101, lastSyncedCatNumber: 100, proofOfCatWork: 7 });
    });
  });

  describe('getCatSvg (cat21 mapping IDX-07)', () => {
    it('serves the Genesis Cat byte-identical to the parser reference SVG', async () => {
      const drizzle = createMockDrizzle({
        where: jest.fn().mockResolvedValue([{
          txHash: GENESIS_ROW.txHash,
          weight: GENESIS_ROW.weight,
          fee: GENESIS_ROW.fee,
          blockHash: GENESIS_ROW.blockHash,
        }]),
      });
      const service = new CatsService(drizzle as any, new CacheService(), createMockSync() as any);
      const reference = readFileSync(
        join(__dirname, '../../../test/fixtures/parser/cat21_0_98316dcb21daaa221865208fe0323616ee6dd84e6020b78bc6908e914ac03892.svg'),
        'utf8',
      );

      expect(await service.getCatSvg(0, GENESIS_ROW.blockHash)).toBe(reference);
    });
  });

  describe('mapToDto', () => {
    it('should handle null mintedBy', async () => {
      const row = { ...GENESIS_ROW, mintedBy: null };
      const drizzle = createMockDrizzle({
        where: jest.fn().mockResolvedValue([row]),
      });
      const service = new CatsService(drizzle as any, primedCache(), createMockSync() as any);

      const result = await service.getCatByNumber(0);
      expect(result!.mintedBy).toBeNull();
    });

    it('should map all 26 DTO fields', async () => {
      const drizzle = createMockDrizzle({
        where: jest.fn().mockResolvedValue([GENESIS_ROW]),
      });
      const cache = new CacheService();
      // Seed lastSyncedCatNumber so categoryPopulation computes the
      // closed-state value for sub1 (drop size = 1, since cat #0 is
      // already synced). Without this, an empty cache returns 0.
      cache.setTotals(63749, 63748);
      const service = new CatsService(drizzle as any, cache, createMockSync() as any);

      const result = await service.getCatByNumber(0);
      expect(result).toEqual(GENESIS_DTO);
    });
  });

  describe('getExtendedHealth', () => {
    it('should return status ok when DB reachable and sync fresh', async () => {
      const drizzle = createMockDrizzle();
      const sync = createMockSync({ lastSuccessAt: new Date() });
      const service = new CatsService(drizzle as any, new CacheService(), sync as any);

      const result = await service.getExtendedHealth();
      expect(result.status).toBe('ok');
      expect(result.database.reachable).toBe(true);
      expect(result.database.error).toBeNull();
      expect(result.database.latencyMs).toBeGreaterThanOrEqual(0);
      expect(result.sync.stalled).toBe(false);
      expect(result.sync.lastSuccessAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(result.sync.secondsSinceLastSuccess).toBeLessThan(5);
      expect(result.imageText).toBe('ok');
    });

    it('imageText "boxes" when cat images cannot render their text, and the status is degraded', async () => {
      renderFontsReady().mockResolvedValueOnce(false);
      const service = new CatsService(createMockDrizzle() as any, new CacheService(), createMockSync({ lastSuccessAt: new Date() }) as any);
      const result = await service.getExtendedHealth();
      expect(result.imageText).toBe('boxes');
      expect(result.status).toBe('degraded');
      expect(result.sync.stalled).toBe(false);
      expect(result.database.reachable).toBe(true);
    });

    it('a DB that is down stays "down" even when the image text is broken too', async () => {
      renderFontsReady().mockResolvedValueOnce(false);
      const drizzle = createMockDrizzle({ execute: jest.fn().mockRejectedValue(new Error('gone')) });
      const service = new CatsService(drizzle as any, new CacheService(), createMockSync({ lastSuccessAt: new Date() }) as any);
      const result = await service.getExtendedHealth();
      expect(result).toMatchObject({ status: 'down', imageText: 'boxes' });
    });

    it('should return status down when DB ping fails', async () => {
      const drizzle = createMockDrizzle({
        execute: jest.fn().mockRejectedValue(new Error('connection terminated: compute time exhausted')),
      });
      const sync = createMockSync({ lastSuccessAt: new Date() });
      const service = new CatsService(drizzle as any, new CacheService(), sync as any);

      const result = await service.getExtendedHealth();
      expect(result.status).toBe('down');
      expect(result.database.reachable).toBe(false);
      expect(result.database.error).toBe('database-error');
      expect(result.database.latencyMs).toBeNull();
    });

    it('should return status degraded when DB reachable but sync has never run', async () => {
      const drizzle = createMockDrizzle();
      const sync = createMockSync({ lastSuccessAt: null });
      const service = new CatsService(drizzle as any, new CacheService(), sync as any);

      const result = await service.getExtendedHealth();
      expect(result.status).toBe('degraded');
      expect(result.database.reachable).toBe(true);
      expect(result.sync.stalled).toBe(true);
      expect(result.sync.lastSuccessAt).toBeNull();
      expect(result.sync.secondsSinceLastSuccess).toBeNull();
    });

    it('should return status degraded when last sync is older than stall threshold', async () => {
      const drizzle = createMockDrizzle();
      const stale = new Date(Date.now() - 10 * 60 * 1000); // 10 min ago
      const sync = createMockSync({ lastSuccessAt: stale });
      const service = new CatsService(drizzle as any, new CacheService(), sync as any);

      const result = await service.getExtendedHealth();
      expect(result.status).toBe('degraded');
      expect(result.sync.stalled).toBe(true);
      expect(result.sync.secondsSinceLastSuccess).toBeGreaterThan(300);
    });

    it('should surface last sync error without changing status when DB is up', async () => {
      const drizzle = createMockDrizzle();
      const sync = createMockSync({
        lastSuccessAt: new Date(),
        lastErrorAt: new Date(Date.now() - 30_000),
        lastError: 'ord-unavailable',
      });
      const service = new CatsService(drizzle as any, new CacheService(), sync as any);

      const result = await service.getExtendedHealth();
      expect(result.status).toBe('ok');
      expect(result.sync.lastError).toBe('ord-unavailable');
      expect(result.sync.lastErrorAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('names a failed DB ping by a fixed code and keeps the driver message in the log', async () => {
      const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const driverError = new Error('connect ECONNREFUSED 10.0.0.5:3306');
      const drizzle = createMockDrizzle({
        execute: jest.fn().mockRejectedValue(driverError),
      });
      const service = new CatsService(drizzle as any, new CacheService(), createMockSync() as any);

      const result = await service.getExtendedHealth();
      expect(result.database).toEqual({ reachable: false, latencyMs: null, error: 'database-error' });
      expect(JSON.stringify(result)).not.toContain('ECONNREFUSED');
      expect(log).toHaveBeenCalledWith(expect.any(String), driverError);
      log.mockRestore();
    });
  });

  describe('searchFacets', () => {
    // Chainable mock that lets every Drizzle query terminate at either
    // .where(), .groupBy(), or .offset() by resolving the chain to [].
    // Each call to .select() returns a fresh chain so parallel queries
    // don't interfere with each other.
    function createChainableDb(resolvedTo: unknown[] = []) {
      const newChain = (): any => {
        const chain: any = {};
        chain.select = jest.fn().mockReturnValue(chain);
        chain.from = jest.fn().mockReturnValue(chain);
        chain.where = jest.fn().mockReturnValue(chain);
        chain.orderBy = jest.fn().mockReturnValue(chain);
        chain.limit = jest.fn().mockReturnValue(chain);
        chain.offset = jest.fn().mockReturnValue(chain);
        chain.groupBy = jest.fn().mockReturnValue(chain);
        chain.then = (resolve: any) => resolve(resolvedTo);
        return chain;
      };
      const root: any = {};
      root.select = jest.fn().mockImplementation(() => newChain());
      return root;
    }

    it('returns a facet record for every search dimension', async () => {
      const db = createChainableDb([]);
      const service = new CatsService({ db } as any, new CacheService(), createMockSync() as any);

      const facets = await service.searchFacets({});
      expect(Object.keys(facets).sort()).toEqual(
        ['background', 'category', 'color', 'crown', 'expression', 'eyes', 'gender', 'genesis', 'glasses', 'pattern', 'pose', 'rarity'].sort(),
      );
    });

    it('rarity facet exposes the three top-N labels', async () => {
      const db = createChainableDb([{ count: 0 }]);
      const service = new CatsService({ db } as any, new CacheService(), createMockSync() as any);

      const facets = await service.searchFacets({});
      expect(Object.keys(facets.rarity).sort()).toEqual(['top100', 'top10', 'top1k'].sort());
    });

    it('genesis facet maps boolean rows to genesis/normal URL labels', async () => {
      const db = createChainableDb([
        { value: true, count: 1 },
        { value: false, count: 152 },
      ]);
      const service = new CatsService({ db } as any, new CacheService(), createMockSync() as any);

      const facets = await service.searchFacets({});
      expect(facets.genesis).toEqual({ genesis: 1, normal: 152 });
    });
  });
});

// A self-returning query chain; override any terminal method to resolve rows.
function selfChain(overrides: Record<string, jest.Mock> = {}) {
  const chain: Record<string, jest.Mock> = {};
  for (const m of ['from', 'where', 'orderBy', 'limit', 'offset']) {
    chain[m] = jest.fn(() => chain as unknown as jest.Mock);
  }
  Object.assign(chain, overrides);
  return chain;
}

describe('CatsService.getCatNumbers', () => {
  it('newest sort uses the in-memory cache shortcut (no DB hop)', async () => {
    const cache = new CacheService();
    cache.setTotals(100, 99); // total=100, lastSynced=99 -> ensureTotalsPrimed is a no-op
    const service = new CatsService(createMockDrizzle() as any, cache, createMockSync() as any);

    const res = await service.getCatNumbers(10, 1, 'newest');

    expect(res).toMatchObject({ total: 100, currentPage: 1, itemsPerPage: 10 });
    // computeCatNumbersForPage(10, 1) with lastSynced 99 -> the newest ten, DESC
    expect(res.catNumbers).toEqual([99, 98, 97, 96, 95, 94, 93, 92, 91, 90]);
  });

  it('rarity sort hits the DB ordered by rarityRank and returns those numbers', async () => {
    const cache = new CacheService();
    cache.setTotals(100, 99);
    const drizzle = createMockDrizzle({ offset: jest.fn().mockResolvedValue([{ catNumber: 0 }, { catNumber: 777 }]) });
    const service = new CatsService(drizzle as any, cache, createMockSync() as any);

    const res = await service.getCatNumbers(25, 1, 'rarity');

    expect(res.catNumbers).toEqual([0, 777]);
    expect(res).toMatchObject({ total: 100, currentPage: 1, itemsPerPage: 25 });
  });
});

/**
 * cat21 mapping RAR-11: `?sort=rarity` orders by the per-band `rarityRank`,
 * so the bands interleave (rank 1 of every band, then rank 2, ...); it is NOT
 * a global `rarityBits` order. The orderBy the service passes is compiled with
 * a real drizzle MySQL builder (`drizzle.mock()`, no connection) to the SQL
 * that reaches MariaDB.
 */
describe('CatsService.getCatNumbers rarity order (cat21 mapping RAR-11)', () => {
  it('orders by rarityRank (NULL last), then catNumber, never by rarityBits', async () => {
    const cache = new CacheService();
    cache.setTotals(100, 99);
    const drizzle = createMockDrizzle({ offset: jest.fn().mockResolvedValue([]) });
    const service = new CatsService(drizzle as any, cache, createMockSync() as any);

    await service.getCatNumbers(25, 1, 'rarity');

    const query = mysqlDrizzle.mock().select({ catNumber: cats.catNumber }).from(cats);
    const orderArgs = drizzle.db.orderBy.mock.calls[0] as Parameters<typeof query.orderBy>;
    const compiled = query.orderBy(...orderArgs).toSQL().sql;
    expect(compiled).toBe(
      'select `cat_number` from `cats` order by `cats`.`rarity_unranked`, `cats`.`rarity_rank`, `cats`.`cat_number`',
    );
    // NULL last: `rarity_unranked` is the stored column `rarity_rank IS NULL` (false sorts before true).
    const generated = cats.rarityUnranked.generated?.as;
    expect(typeof generated === 'object' && generated !== null && 'queryChunks' in generated
      ? new MySqlDialect().sqlToQuery(generated as SQL).sql
      : generated).toBe('`rarity_rank` IS NULL');
    expect(cats.rarityUnranked.generated?.mode).toBe('stored');
  });
});

describe('CatsService.randomCatNumber', () => {
  const cache = () => { const c = new CacheService(); c.setTotals(100, 99); return c; };

  it('returns null when the filtered count is zero', async () => {
    const drizzle = { db: { select: jest.fn(() => selfChain({ where: jest.fn().mockResolvedValue([{ count: 0 }]) })) } };
    const service = new CatsService(drizzle as any, cache(), createMockSync() as any);
    expect(await service.randomCatNumber({})).toBeNull();
  });

  it('returns the cat number at the randomly-offset row when matches exist', async () => {
    const countChain = selfChain({ where: jest.fn().mockResolvedValue([{ count: 5 }]) });
    const pickChain = selfChain({ offset: jest.fn().mockResolvedValue([{ catNumber: 42 }]) });
    const drizzle = { db: { select: jest.fn((proj: Record<string, unknown>) => ('count' in proj ? countChain : pickChain)) } };
    const service = new CatsService(drizzle as any, cache(), createMockSync() as any);
    expect(await service.randomCatNumber({})).toBe(42);
  });
});

describe('CatsService.findSamplesByFeeRate', () => {
  const cache = () => { const c = new CacheService(); c.setTotals(100, 99); return c; };

  it('returns [] for an empty rate list (no queries)', async () => {
    const drizzle = { db: { select: jest.fn() } };
    const service = new CatsService(drizzle as any, cache(), createMockSync() as any);
    expect(await service.findSamplesByFeeRate([])).toEqual([]);
    expect(drizzle.db.select).not.toHaveBeenCalled();
  });

  it('maps each rate to its nearest cat (null when no cat is in the +/-0.5 window), in input order', async () => {
    const drizzle = { db: { execute: jest.fn().mockResolvedValue([[{ i: 0, catNumber: 6, feeRate: 68.8 }, { i: 0, catNumber: 7, feeRate: 69.1 }]]) } };
    const service = new CatsService(drizzle as any, cache(), createMockSync() as any);

    const res = await service.findSamplesByFeeRate([69, 999]);

    expect(res).toEqual([
      { feeRate: 69, catNumber: 7 },
      { feeRate: 999, catNumber: null },
    ]);
    expect(drizzle.db.execute).toHaveBeenCalledTimes(1);
  });
});
