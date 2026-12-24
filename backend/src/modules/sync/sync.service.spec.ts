/**
 * @test-kind unit
 * Real:   SyncService, deriveCategory
 * Faked:  OrdClientService, ElectrsClientService, CatsService, CacheService, Drizzle db -> hand-written jest.fn() doubles
 *         (cat #68's ord and electrs answers are captured mainnet responses, test/fixtures/{ord,esplora})
 *         SyncService.sync, backfillDominantColorCategory, recomputeRarityForAllCategories, logger.warn -> jest.spyOn on the SUT (the @Interval wrapper and the init chain only)
 * Proves: categories are disjoint bands; sync inserts new cats with traits and their mint output value, records health, and the init backfill chain survives a failing step
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { deriveCategory } from '../shared/categories';
import { parseTxIo } from './electrs-client.service';
import { SyncService } from './sync.service';

const FIXTURES = join(__dirname, '../../../test/fixtures');
const CAT68_MINT_TXID = '0000473ab92938e77126c968807e81e393b094de7cdb04035f24fafc932f183c';
/** cat21-ord `/cat/68` and our electrs `/tx/<mint txid>`, both captured 2026-12-08 (README in each folder). */
const CAT68_ORD = JSON.parse(readFileSync(join(FIXTURES, 'ord/cat-68.json'), 'utf8'));
const CAT68_MINT_TX = JSON.parse(readFileSync(join(FIXTURES, `esplora/tx-${CAT68_MINT_TXID}.json`), 'utf8'));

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

  /** An Esplora `/tx` reduced to `TxIo`, for the mint tx of the cat whose txid encodes its number. */
  function mintTxIo(txid: string) {
    const n = parseInt(txid, 16);
    return {
      txid,
      vin: [{ txid: 'ab'.repeat(32), vout: 0, prevoutValue: 10_000 }],
      vout: [
        { scriptpubkey: '5120' + '00'.repeat(32), address: 'bc1p...', value: 546 + n },
        { scriptpubkey: '0014' + '00'.repeat(20), address: 'bc1q...', value: 5_000 },
      ],
      confirmation: { blockHeight: 800000 + n, blockTime: 1700000000 + n },
    };
  }

  function createMocks(localMax: number | null = null, remoteMax = 5) {
    const insertMock = jest.fn().mockReturnValue({
      values: jest.fn().mockResolvedValue(undefined),
    });

    const drizzle = {
      db: {
        select: jest.fn().mockReturnValue({
          // The table's maxima; the blocks of its newest cats all match (none listed).
          from: jest.fn(() => Object.assign(Promise.resolve([{ maxCatNumber: localMax, height: localMax === null ? null : 800000 + localMax }]), {
            where: () => ({ groupBy: async () => [], orderBy: () => ({ limit: async () => [] }) }),
          })),
        }),
        insert: insertMock,
      },
    };

    const ordClient = {
      getBlockHeight: jest.fn().mockResolvedValue(900000),
      getLatestCatNumber: jest.fn().mockResolvedValue(remoteMax),
      getCat: jest.fn().mockImplementation((n: number) => Promise.resolve(makeCat(n))),
    };

    const cache = { onNewCatsSynced: jest.fn(), setProofOfCatWork: jest.fn() };
    // electrs answers each mint txid with a first output of 546 + the cat
    // number, so a row's `value` shows which tx it was read from.
    const electrsClient = {
      getTxIo: jest.fn().mockImplementation((txid: string) => Promise.resolve(mintTxIo(txid))),
    };
    const service = new SyncService(drizzle as any, ordClient as any, electrsClient as any, cache as any);
    return { service, drizzle, ordClient, electrsClient, insertMock, cache };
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
    const insertedValues = insertMock.mock.results[0].value.values.mock.calls[0][0];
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
    const inserted = insertMock.mock.results[0].value.values.mock.calls[0][0];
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
      insertMock.mock.results[0].value.values.mock.calls[0][0];
    expect(insertedValues).toHaveLength(1);
    expect(insertedValues[0].catNumber).toBe(0);
  });

  // --- Mint value (cat21 mapping IDX-03) ---

  function insertedRows(insertMock: jest.Mock) {
    return insertMock.mock.results[0].value.values.mock.calls[0][0];
  }

  it('stores the mint output value, not the value of the output the cat sits on now (cat #68)', async () => {
    const { service, ordClient, electrsClient, insertMock } = createMocks(67, 68);
    ordClient.getCat.mockResolvedValue(CAT68_ORD);
    electrsClient.getTxIo.mockResolvedValue(parseTxIo(CAT68_MINT_TX));

    await service.sync();

    expect(electrsClient.getTxIo).toHaveBeenCalledWith(CAT68_MINT_TXID);
    const [row] = insertedRows(insertMock);
    expect(CAT68_ORD.value).toBe(3079999884264);
    expect(row.value).toBe(2312);
  });

  it('copies ord fields, renders traits with the parser and bands with deriveCategory (cat #68; cat21 mapping IDX-01, IDX-02, IDX-04, IDX-05, CAT-01)', async () => {
    const { service, ordClient, electrsClient, insertMock } = createMocks(67, 68);
    ordClient.getCat.mockResolvedValue(CAT68_ORD);
    electrsClient.getTxIo.mockResolvedValue(parseTxIo(CAT68_MINT_TX));

    await service.sync();

    // Expected values: backend2.cat21.space /api/cat/68 on 2026-12-08, whose
    // traits a fresh parser run reproduced (mapping verifier, 1064 cats, 0 diffs).
    expect(insertedRows(insertMock)[0]).toMatchObject({
      catNumber: 68,
      txHash: CAT68_MINT_TXID,
      blockHash: '0000000000000000000329f3b03cd24d5d0fb0782bb199ad4d2f781c9aaae78e',
      blockHeight: 837970,
      mintedAt: new Date('2024-04-06T12:37:19.000Z'),
      mintedBy: 'bc1p76gl0c0kyeqvhaxg9rccfwuan2d6jkcyxlvz2chts5gf99s4qjysmk5x0t',
      fee: 1386,
      weight: 616,
      size: 205,
      feeRate: 9,
      sat: 213114546148717,
      category: 'sub1k',
      genesis: false,
      catColors: ['#0f3300', '#1d6600', '#42e500', '#92ff66', '#faff99'],
      gender: 'Male',
      designIndex: 123,
      designPose: 'Stalking',
      designExpression: 'Shy',
      designPattern: 'Eyepatch',
      designFacing: 'Right',
      laserEyes: 'Green',
      background: 'Block9',
      backgroundColors: ['#1d3300', '#0f1900', '#162600', '#ff9900', '#cc7a00', '#ffad33'],
      crown: 'None',
      glasses: 'None',
      glassesColors: [],
    });
  });

  it('refuses to advance past a cat whose mint tx electrs cannot read', async () => {
    const { service, electrsClient, insertMock } = createMocks(-1, 2);
    electrsClient.getTxIo.mockImplementation((txid: string) =>
      Promise.resolve(parseInt(txid, 16) === 1 ? 'unknown' : mintTxIo(txid)),
    );

    await service.sync();

    const rows = insertedRows(insertMock);
    expect(rows.map((r: { catNumber: number }) => r.catNumber)).toEqual([0]);
    expect(rows[0].value).toBe(546);
  });

  it('stores a null sat for an unbound cat (cat21 mapping MISS-02)', async () => {
    const { service, ordClient, insertMock } = createMocks(-1, 0);
    ordClient.getCat.mockResolvedValue({ ...makeCat(0), sat: null, value: null });

    await service.sync();

    const [row] = insertedRows(insertMock);
    expect(row.sat).toBeNull();
    expect(row.value).toBe(546);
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

  it('never fetches a cursed (negative-numbered) cat, a deliberate deviation (cat21 mapping PROTO-05)', async () => {
    // ord numbers a cursed cat -(n+1). The sync walks localMax+1 .. remoteMax,
    // so a negative newest number syncs nothing and a negative number is never
    // requested. Mainnet has no cursed cat (ord /status `cursed_cats: 0`).
    const { service, ordClient, insertMock } = createMocks(-1, -3);
    await service.sync();
    expect(ordClient.getCat).not.toHaveBeenCalled();
    expect(insertMock).not.toHaveBeenCalled();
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

  describe('getSyncHealth of a sync that stops before a cat', () => {
    it.each([
      ['ord does not know it yet', 0, () => Promise.resolve(null)],
      ['it cannot be read, after other cats were stored', 1, () => Promise.reject(new Error('timeout'))],
    ])('%s: cat-unreadable and no success, until the cat is stored', async (_label, stored, answer) => {
      const { service, ordClient } = createMocks(-1, 1);
      ordClient.getCat.mockImplementation((n: number) => (n < stored ? Promise.resolve(makeCat(n)) : answer()));
      await service.sync();
      expect(service.getSyncHealth()).toEqual({ lastSuccessAt: null, lastErrorAt: expect.any(Date), lastError: 'cat-unreadable' });

      ordClient.getCat.mockImplementation((n: number) => Promise.resolve(makeCat(n)));
      await service.sync();
      expect(service.getSyncHealth().lastSuccessAt).toBeInstanceOf(Date);
    });
  });

  describe('getSyncHealth after a failed sync', () => {
    it.each([
      ['ord does not answer', 'ord-unavailable', (m: ReturnType<typeof createMocks>) =>
        jest.spyOn((m.service as unknown as { ordClient: { getLatestCatNumber(): Promise<number> } }).ordClient, 'getLatestCatNumber')
          .mockRejectedValue(new Error('ord API error: 502 for http://127.0.0.1:8080/cats'))],
      ['the insert fails', 'database-error', (m: ReturnType<typeof createMocks>) =>
        m.insertMock.mockImplementation(() => { throw new Error('Failed query: insert into `cats` values (?)'); })],
    ])('names a fixed code when %s and logs the message', async (_, code, fail) => {
      const log = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const mocks = createMocks(9, 10);
      fail(mocks);
      await mocks.service.sync();
      const health = mocks.service.getSyncHealth();
      expect(health.lastError).toBe(code);
      expect(health.lastErrorAt).toBeInstanceOf(Date);
      expect(log).toHaveBeenCalledWith('Sync failed', expect.any(Error));
      log.mockRestore();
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
      const mintValue = jest.spyOn(service, 'backfillMintValue').mockResolvedValue(undefined);

      await service.onModuleInit();
      await new Promise((r) => setImmediate(r)); // flush the fire-and-forget chain

      expect(backfill).toHaveBeenCalledTimes(1);
      expect(rarity).toHaveBeenCalledTimes(1);
      expect(mintValue).toHaveBeenCalledTimes(1);
    });

    it('swallows a backfill failure (onModuleInit resolves, warn logged, rarity skipped)', async () => {
      const { service } = createMocks();
      jest.spyOn(service as unknown as { backfillDominantColorCategory: () => Promise<void> }, 'backfillDominantColorCategory').mockRejectedValue(new Error('boom'));
      const rarity = jest.spyOn(service as unknown as { recomputeRarityForAllCategories: () => Promise<void> }, 'recomputeRarityForAllCategories').mockResolvedValue(undefined);
      jest.spyOn(service, 'backfillMintValue').mockResolvedValue(undefined);
      const warn = jest.spyOn((service as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => {});

      await expect(service.onModuleInit()).resolves.toBeUndefined();
      await new Promise((r) => setImmediate(r));

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Boot-time backfill failed: boom'));
      expect(rarity).not.toHaveBeenCalled(); // .then(rarity) skipped, chain went to .catch
    });
  });

  describe('backfillMintValue', () => {
    /** A drizzle double whose select returns the given pages in order and records every UPDATE. */
    function backfillDb(pages: { catNumber: number; txHash: string }[][]) {
      const limit = jest.fn();
      for (const page of pages) limit.mockResolvedValueOnce(page);
      limit.mockResolvedValue([]);
      const updates: { value: number; where: unknown }[] = [];
      return {
        updates,
        db: {
          select: jest.fn(() => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit }) }) }) })),
          update: jest.fn(() => ({
            set: (set: { value: number }) => ({
              where: (where: unknown) => {
                updates.push({ value: set.value, where });
                return Promise.resolve(undefined);
              },
            }),
          })),
        },
      };
    }

    it('fills each NULL row with its mint tx first-output value', async () => {
      const drizzle = backfillDb([[{ catNumber: 68, txHash: CAT68_MINT_TXID }]]);
      const electrsClient = { getTxIo: jest.fn().mockResolvedValue(parseTxIo(CAT68_MINT_TX)) };
      const service = new SyncService(drizzle as any, {} as any, electrsClient as any, {} as any);

      await service.backfillMintValue();

      expect(electrsClient.getTxIo).toHaveBeenCalledWith(CAT68_MINT_TXID);
      expect(drizzle.updates.map((u) => u.value)).toEqual([2312]);
    });

    it('leaves a row electrs cannot answer NULL, warns, and fills the rest', async () => {
      const drizzle = backfillDb([[
        { catNumber: 1, txHash: (1).toString(16).padStart(64, '0') },
        { catNumber: 2, txHash: (2).toString(16).padStart(64, '0') },
      ]]);
      const electrsClient = {
        getTxIo: jest.fn().mockImplementation((txid: string) =>
          Promise.resolve(parseInt(txid, 16) === 1 ? 'not-found' : mintTxIo(txid)),
        ),
      };
      const service = new SyncService(drizzle as any, {} as any, electrsClient as any, {} as any);
      const warn = jest.spyOn((service as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => {});

      await service.backfillMintValue();

      expect(drizzle.updates.map((u) => u.value)).toEqual([548]);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('cat #1 left NULL'));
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
      const service = new SyncService(drizzle as any, {} as any, {} as any, {} as any);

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
      const service = new SyncService(drizzle as any, {} as any, {} as any, {} as any);
      await (service as unknown as { backfillDominantColorCategory: () => Promise<void> }).backfillDominantColorCategory();
      expect(drizzle.db.update).not.toHaveBeenCalled();
    });
  });
});
