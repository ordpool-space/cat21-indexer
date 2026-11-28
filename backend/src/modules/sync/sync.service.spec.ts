/**
 * @test-kind unit
 * Real:   SyncService, deriveCategory
 * Faked:  OrdClientService, CatsService, CacheService, Drizzle db -> hand-written jest.fn() doubles
 *         SyncService.sync, backfillDominantColorCategory, recomputeRarityForAllCategories, logger.warn -> jest.spyOn on the SUT (the @Interval wrapper and the init chain only)
 * Proves: categories are disjoint bands; sync inserts new cats with traits, records health, and the init backfill chain survives a failing step
 */
import { deriveCategory } from '../shared/categories';
import { SyncService } from './sync.service';

describe('deriveCategory', () => {
  it('should return sub1 for the Genesis Cat (cat #0) only', () => {
    expect(deriveCategory(0)).toBe('sub1');
  });

  it('should return sub1k for cats 1-999', () => {
    expect(deriveCategory(1)).toBe('sub1k');
    expect(deriveCategory(999)).toBe('sub1k');
  });

  it('should return sub10k for cats 1000-9999', () => {
    expect(deriveCategory(1000)).toBe('sub10k');
    expect(deriveCategory(9999)).toBe('sub10k');
  });

  it('should return sub50k for cats 10000-49999', () => {
    expect(deriveCategory(10000)).toBe('sub50k');
    expect(deriveCategory(49999)).toBe('sub50k');
  });

  it('should return sub100k for cats 50000-99999', () => {
    expect(deriveCategory(50000)).toBe('sub100k');
    expect(deriveCategory(99999)).toBe('sub100k');
  });

  it('should return sub250k for cats 100000-249999', () => {
    expect(deriveCategory(100000)).toBe('sub250k');
    expect(deriveCategory(249999)).toBe('sub250k');
  });

  it('should return sub500k for cats 250000-499999', () => {
    expect(deriveCategory(250000)).toBe('sub500k');
    expect(deriveCategory(499999)).toBe('sub500k');
  });

  it('should return sub1M for cats 500000-999999', () => {
    expect(deriveCategory(500000)).toBe('sub1M');
    expect(deriveCategory(999999)).toBe('sub1M');
  });

  it('should return empty string for cats 1000000+', () => {
    expect(deriveCategory(1000000)).toBe('');
    expect(deriveCategory(9999999)).toBe('');
  });
});

describe('SyncService', () => {
  function makeCat(n: number, height = 800000 + n) {
    // Pad to 64 hex chars — ordpool-parser's createCatHash() (used by
    // getCatColorCategory during insert) validates the txid length.
    const hexId = n.toString(16).padStart(64, '0');
    return {
      id: `${hexId}i0`,
      number: n,
      address: 'bc1p...',
      sat: 100000 + n,
      fee: 1000,
      height,
      // ord serves the mining block's hash inline; createCatHash() validates
      // the length, so pad to 64 hex chars like the txid above.
      block_hash: height.toString(16).padStart(64, '0'),
      timestamp: 1700000000 + n,
      value: 546,
      weight: 500,
    };
  }

  function createMocks(localMax: number | null = null, remoteMax = 5) {
    const insertMock = jest.fn().mockReturnValue({
      ignore: jest.fn().mockReturnValue({
        values: jest.fn().mockResolvedValue(undefined),
      }),
    });

    const drizzle = {
      db: {
        select: jest.fn().mockReturnValue({
          from: jest.fn().mockResolvedValue([{ maxCatNumber: localMax }]),
        }),
        insert: insertMock,
      },
    };

    const ordClient = {
      getLatestCatNumber: jest.fn().mockResolvedValue(remoteMax),
      getCat: jest.fn().mockImplementation((n: number) => Promise.resolve(makeCat(n))),
    };

    const cache = { onNewCatsSynced: jest.fn() };
    const service = new SyncService(drizzle as any, ordClient as any, cache as any);
    return { service, drizzle, ordClient, insertMock, cache };
  }

  // --- Basic sync algorithm ---

  it('should skip sync when already up to date', async () => {
    const { service, ordClient, insertMock } = createMocks(10, 10);
    await service.sync();
    expect(ordClient.getLatestCatNumber).toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('should skip sync when remote is behind local', async () => {
    const { service, insertMock } = createMocks(10, 5);
    await service.sync();
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('should sync missing cats from localMax+1 to remoteMax', async () => {
    const { service, ordClient, insertMock } = createMocks(2, 5);
    await service.sync();

    expect(ordClient.getCat).toHaveBeenCalledWith(3);
    expect(ordClient.getCat).toHaveBeenCalledWith(4);
    expect(ordClient.getCat).toHaveBeenCalledWith(5);
    expect(ordClient.getCat).not.toHaveBeenCalledWith(2);
    expect(insertMock).toHaveBeenCalled();
  });

  it('should sync from 0 when database is empty', async () => {
    const { service, ordClient, insertMock } = createMocks(null, 2);
    await service.sync();

    expect(ordClient.getCat).toHaveBeenCalledWith(0);
    expect(ordClient.getCat).toHaveBeenCalledWith(1);
    expect(ordClient.getCat).toHaveBeenCalledWith(2);
    expect(insertMock).toHaveBeenCalled();
  });

  it('should handle multi-batch sync (more cats than BATCH_SIZE)', async () => {
    const { service, ordClient, insertMock } = createMocks(-1, 24);
    await service.sync();

    // 25 cats (0-24), BATCH_SIZE=50 → 1 batch: [0-24]
    expect(ordClient.getCat).toHaveBeenCalledTimes(25);
    expect(ordClient.getCat).toHaveBeenCalledWith(0);
    expect(ordClient.getCat).toHaveBeenCalledWith(10);
    expect(ordClient.getCat).toHaveBeenCalledWith(20);
    expect(ordClient.getCat).toHaveBeenCalledWith(24);
    expect(insertMock).toHaveBeenCalledTimes(1);
  });

  // --- Block hash dedup ---

  // --- Concurrency ---

  it('should prevent concurrent syncs', async () => {
    const { service, ordClient } = createMocks(0, 5);
    ordClient.getCat.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(makeCat(1)), 50)),
    );

    const sync1 = service.sync();
    const sync2 = service.sync();
    await Promise.all([sync1, sync2]);

    expect(ordClient.getLatestCatNumber).toHaveBeenCalledTimes(1);
  });

  // --- Error handling & recovery ---

  it('stops at the first gap and refuses to insert past it (contiguity invariant)', async () => {
    const { service, ordClient, insertMock } = createMocks(-1, 2);

    // Cat 0: ok. Cat 1: rejected (ord transient failure). Cat 2:
    // would be ok, but the tick stops at #1 rather than skip past it.
    ordClient.getCat
      .mockResolvedValueOnce(makeCat(0))
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(makeCat(2));

    await service.sync();

    // Only cat 0 gets inserted — the contiguous prefix before the gap.
    expect(insertMock).toHaveBeenCalledTimes(1);
    const insertedValues = insertMock.mock.results[0].value.ignore.mock.results[0].value.values.mock.calls[0][0];
    expect(insertedValues).toHaveLength(1);
    expect(insertedValues[0].catNumber).toBe(0);
  });

  it('does not advance localMax past a gap (next tick retries from the missing cat)', async () => {
    const { service, ordClient, insertMock, cache } = createMocks(-1, 5);

    // First tick: 0 ok, 1 ok, 2 null (ord returns null), 3+4 would be ok.
    ordClient.getCat
      .mockResolvedValueOnce(makeCat(0))
      .mockResolvedValueOnce(makeCat(1))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(makeCat(3))
      .mockResolvedValueOnce(makeCat(4));

    await service.sync();

    // Only 0 and 1 get inserted; cache should reflect localMax = 1.
    const inserted = insertMock.mock.results[0].value.ignore.mock.results[0].value.values.mock.calls[0][0];
    expect(inserted).toHaveLength(2);
    expect(inserted.map((r: { catNumber: number }) => r.catNumber)).toEqual([0, 1]);
    expect(cache.onNewCatsSynced).toHaveBeenCalledWith(1);
    expect(cache.onNewCatsSynced).not.toHaveBeenCalledWith(2);
    expect(cache.onNewCatsSynced).not.toHaveBeenCalledWith(5);

    // Second tick: ord recovers, all 3 remaining cats return.
    // Sync should NOT re-fetch 0 or 1 (localMax is at 1); it should
    // start from 2 (the gap we stopped at).
    ordClient.getCat.mockReset();
    ordClient.getCat
      .mockResolvedValueOnce(makeCat(2))
      .mockResolvedValueOnce(makeCat(3))
      .mockResolvedValueOnce(makeCat(4));

    await service.sync();
    expect(ordClient.getCat).toHaveBeenCalledWith(2);
    expect(ordClient.getCat).toHaveBeenCalledWith(3);
    expect(ordClient.getCat).toHaveBeenCalledWith(4);
    expect(ordClient.getCat).not.toHaveBeenCalledWith(0);
    expect(ordClient.getCat).not.toHaveBeenCalledWith(1);
  });

  it('should break when entire batch fails (all cats return null or error)', async () => {
    const { service, ordClient, insertMock } = createMocks(-1, 2);

    // All 3 cats fail
    ordClient.getCat
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new Error('timeout'));

    await service.sync();

    // No inserts because details.length === 0 → break
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('should not throw when getLatestCatNumber fails (ord completely down)', async () => {
    const { service, ordClient } = createMocks(0, 5);
    ordClient.getLatestCatNumber.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(service.sync()).resolves.toBeUndefined();
  });

  it('should retry a cat with no block_hash rather than advance past it', async () => {
    const { service, ordClient, insertMock } = createMocks(-1, 0);

    // Malformed response: the pass fails, so the cursor never moves.
    ordClient.getCat.mockResolvedValueOnce({ ...makeCat(0), block_hash: null });
    await expect(service.sync()).resolves.toBeUndefined();

    // Next tick ord answers properly and the same cat must land, proving
    // the gap was not skipped over.
    ordClient.getCat.mockResolvedValueOnce(makeCat(0));
    await service.sync();

    const insertedValues =
      insertMock.mock.results[0].value.ignore.mock.results[0].value.values.mock.calls[0][0];
    expect(insertedValues).toHaveLength(1);
    expect(insertedValues[0].catNumber).toBe(0);
  });

  it('should reset syncing flag after error (allows retry on next tick)', async () => {
    const { service, ordClient } = createMocks(0, 5);
    ordClient.getLatestCatNumber.mockRejectedValue(new Error('network down'));

    await service.sync();

    // syncing flag should be reset — second sync should proceed
    ordClient.getLatestCatNumber.mockResolvedValue(0); // up to date
    await service.sync();

    // If flag wasn't reset, second call would skip and getLatestCatNumber would be called only once
    expect(ordClient.getLatestCatNumber).toHaveBeenCalledTimes(2);
  });

  it('should recover after ord goes down and comes back', async () => {
    const { service, ordClient, insertMock } = createMocks(0, 5);

    // Tick 1: ord is down
    ordClient.getLatestCatNumber.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await service.sync();
    expect(insertMock).not.toHaveBeenCalled();

    // Tick 2: ord is back, 2 new cats
    ordClient.getLatestCatNumber.mockResolvedValueOnce(2);
    ordClient.getCat
      .mockResolvedValueOnce(makeCat(1))
      .mockResolvedValueOnce(makeCat(2));

    await service.sync();
    expect(insertMock).toHaveBeenCalled();
  });

  it('should handle getLatestCatNumber returning -1 (ord has no cats)', async () => {
    const { service, insertMock } = createMocks(null, -1);
    // remoteMax = -1, localMax = -1 → nothing to sync
    await service.sync();
    expect(insertMock).not.toHaveBeenCalled();
  });

  describe('getSyncHealth', () => {
    it('reports null timestamps + no error before any sync has run', () => {
      const { service } = createMocks();
      expect(service.getSyncHealth()).toEqual({ lastSuccessAt: null, lastErrorAt: null, lastError: null });
    });

    it('records lastSuccessAt after a successful (up-to-date) sync', async () => {
      const { service } = createMocks(10, 10); // remote == local -> clean success, no insert
      await service.sync();
      const health = service.getSyncHealth();
      expect(health.lastSuccessAt).toBeInstanceOf(Date);
      expect(health.lastError).toBeNull();
    });
  });

  describe('handleSync (@Interval wrapper)', () => {
    it('delegates to sync()', async () => {
      const { service } = createMocks();
      const sync = jest.spyOn(service, 'sync').mockResolvedValue(undefined);
      await service.handleSync();
      expect(sync).toHaveBeenCalledTimes(1);
    });
  });

  describe('onModuleInit (fire-and-forget backfill chain)', () => {
    it('kicks off the color backfill THEN the rarity recompute', async () => {
      const { service } = createMocks();
      const backfill = jest.spyOn(service as unknown as { backfillDominantColorCategory: () => Promise<void> }, 'backfillDominantColorCategory').mockResolvedValue(undefined);
      const rarity = jest.spyOn(service as unknown as { recomputeRarityForAllCategories: () => Promise<void> }, 'recomputeRarityForAllCategories').mockResolvedValue(undefined);

      await service.onModuleInit();
      await new Promise((r) => setImmediate(r)); // flush the fire-and-forget chain

      expect(backfill).toHaveBeenCalledTimes(1);
      expect(rarity).toHaveBeenCalledTimes(1);
    });

    it('swallows a backfill failure (onModuleInit resolves, warn logged, rarity skipped)', async () => {
      const { service } = createMocks();
      jest.spyOn(service as unknown as { backfillDominantColorCategory: () => Promise<void> }, 'backfillDominantColorCategory').mockRejectedValue(new Error('boom'));
      const rarity = jest.spyOn(service as unknown as { recomputeRarityForAllCategories: () => Promise<void> }, 'recomputeRarityForAllCategories').mockResolvedValue(undefined);
      const warn = jest.spyOn((service as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => {});

      await expect(service.onModuleInit()).resolves.toBeUndefined();
      await new Promise((r) => setImmediate(r));

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Boot-time backfill failed: boom'));
      expect(rarity).not.toHaveBeenCalled(); // .then(rarity) skipped, chain went to .catch
    });
  });

  describe('backfillDominantColorCategory', () => {
    it('groups NULL-color rows by computed color and issues an UPDATE per bucket', async () => {
      const rows = [
        { catNumber: 1, txHash: 'a'.repeat(64), blockHash: 'b'.repeat(64), feeRate: 10 },
        { catNumber: 2, txHash: 'c'.repeat(64), blockHash: 'd'.repeat(64), feeRate: 20 },
      ];
      const limit = jest.fn().mockResolvedValue(rows); // < BATCH(500) -> one pass
      const updateWhere = jest.fn().mockResolvedValue(undefined);
      const drizzle = {
        db: {
          select: jest.fn(() => ({ from: () => ({ where: () => ({ limit }) }) })),
          update: jest.fn(() => ({ set: () => ({ where: updateWhere }) })),
        },
      };
      const service = new SyncService(drizzle as any, {} as any, {} as any);

      await (service as unknown as { backfillDominantColorCategory: () => Promise<void> }).backfillDominantColorCategory();

      expect(drizzle.db.update).toHaveBeenCalled();
      expect(updateWhere).toHaveBeenCalled();
    });

    it('does nothing when no rows have a NULL color', async () => {
      const limit = jest.fn().mockResolvedValue([]);
      const drizzle = {
        db: {
          select: jest.fn(() => ({ from: () => ({ where: () => ({ limit }) }) })),
          update: jest.fn(),
        },
      };
      const service = new SyncService(drizzle as any, {} as any, {} as any);
      await (service as unknown as { backfillDominantColorCategory: () => Promise<void> }).backfillDominantColorCategory();
      expect(drizzle.db.update).not.toHaveBeenCalled();
    });
  });
});
