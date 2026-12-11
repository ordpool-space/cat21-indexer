/**
 * @test-kind integration
 * Real:   MariaDB of the regtest stack with every migration applied (incl. 0017 rarity_unranked + the two rarity-order
 *         indexes), CatsService.searchCatNumbers and the query it sends, CacheService
 * Faked:  ConfigService -> a stub answering DATABASE_URL; SyncService -> unused stub (the sync is not under test)
 * Proves: the rarity order is unchanged (rank ascending, ties by cat number, unranked cats last); the stored
 *         `rarity_unranked` column follows `rarity_rank` when a rank is written or cleared; and MariaDB serves both
 *         rarity-sorted queries from the new indexes without a filesort
 */
import { ConfigService } from '@nestjs/config';
import { and, gte, sql } from 'drizzle-orm';
import { stackPort } from 'ordpool-sdk/e2e/stack';

import { CacheService } from '../shared/cache/cache.service';
import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { cats } from '../shared/drizzle/schema/cats';
import { CatsService, RARITY_ORDER } from './cats.service';

const DATABASE_URL = process.env.DATABASE_URL ?? `mysql://cat21:cat21@127.0.0.1:${stackPort('mariadb')}/cat21`;

// Rows of this spec live far above any cat the regtest chain mints and in a
// category of their own, and are deleted afterwards, so the sync specs never
// see them.
const FIRST = 9_000_000;
const ROWS = 2_000;
const CATEGORY = 'regtest-rarity-order';

function configStub(value: string): ConfigService {
  return { getOrThrow: () => value, get: () => undefined } as unknown as ConfigService;
}

/** Rank of row i: ties every 7 ranks, the last 100 rows unranked. */
const rankOf = (i: number): number | null => (i >= ROWS - 100 ? null : 1 + ((i * 37) % 500));

describe('rarity order against a REAL MariaDB (no mock)', () => {
  let drizzle: DrizzleService;
  let service: CatsService;

  beforeAll(async () => {
    drizzle = new DrizzleService(configStub(DATABASE_URL));
    await drizzle.onModuleInit();
    await drizzle.db.delete(cats).where(gte(cats.catNumber, FIRST));
    const rows = Array.from({ length: ROWS }, (_, i) => ({
      catNumber: FIRST + i,
      txHash: (FIRST + i).toString(16).padStart(64, '0'),
      blockHash: 'b'.repeat(64),
      blockHeight: 824_205,
      mintedAt: new Date('2024-01-01T00:00:00Z'),
      fee: 1_000,
      weight: 400,
      size: 100,
      feeRate: 2.5,
      category: CATEGORY,
      rarityRank: rankOf(i),
    }));
    for (let i = 0; i < rows.length; i += 500) await drizzle.db.insert(cats).values(rows.slice(i, i + 500));
    await drizzle.db.execute(sql`ANALYZE TABLE cats`);

    const cache = new CacheService();
    cache.setTotals(FIRST + ROWS, FIRST + ROWS - 1);
    service = new CatsService(drizzle, cache, {} as never);
  }, 60_000);

  afterAll(async () => {
    await drizzle?.db.delete(cats).where(gte(cats.catNumber, FIRST));
    await drizzle?.onModuleDestroy();
  });

  it('a category sorted by rarity: rank ascending, ties by cat number, unranked last', async () => {
    const expected = Array.from({ length: ROWS }, (_, i) => ({ n: FIRST + i, r: rankOf(i) }))
      .sort((a, b) => (a.r === null ? 1 : 0) - (b.r === null ? 1 : 0) || (a.r ?? 0) - (b.r ?? 0) || a.n - b.n)
      .map((x) => x.n);
    const firstPage = await service.searchCatNumbers({ category: [CATEGORY] }, 100, 1, 'rarity');
    const lastPage = await service.searchCatNumbers({ category: [CATEGORY] }, 100, ROWS / 100, 'rarity');
    expect(firstPage.total).toBe(ROWS);
    expect(firstPage.catNumbers).toEqual(expected.slice(0, 100));
    expect(lastPage.catNumbers).toEqual(expected.slice(ROWS - 100));
    expect(lastPage.catNumbers).toEqual(Array.from({ length: 100 }, (_, i) => FIRST + ROWS - 100 + i));
  });

  it('rarity_unranked follows rarity_rank on update', async () => {
    const ours = and(gte(cats.catNumber, FIRST), sql`${cats.catNumber} < ${FIRST + 2}`);
    await drizzle.db.update(cats).set({ rarityRank: null }).where(sql`${cats.catNumber} = ${FIRST}`);
    await drizzle.db.update(cats).set({ rarityRank: 3 }).where(sql`${cats.catNumber} = ${FIRST + 1}`);
    const rows = await drizzle.db.select({ n: cats.catNumber, u: cats.rarityUnranked }).from(cats).where(ours).orderBy(cats.catNumber);
    expect(rows).toEqual([{ n: FIRST, u: true }, { n: FIRST + 1, u: false }]);
    await drizzle.db.update(cats).set({ rarityRank: rankOf(0) }).where(sql`${cats.catNumber} = ${FIRST}`);
    await drizzle.db.update(cats).set({ rarityRank: rankOf(1) }).where(sql`${cats.catNumber} = ${FIRST + 1}`);
  });

  /** EXPLAIN of the exact query a drizzle builder sends. */
  async function explain(query: { toSQL(): { sql: string; params: unknown[] } }): Promise<{ key: string | null; Extra: string }[]> {
    const { sql: text, params } = query.toSQL();
    const [rows] = (await drizzle.db.execute(sql.raw(`EXPLAIN ${mysqlInline(text, params)}`))) as unknown as [{ key: string | null; Extra: string }[]];
    return rows;
  }

  it('/api/cats/numbers?sort=rarity (RARITY_ORDER) walks idx_cats_rarity_order without a filesort', async () => {
    const plan = await explain(
      drizzle.db.select({ catNumber: cats.catNumber }).from(cats)
        .orderBy(...RARITY_ORDER).limit(48).offset(960),
    );
    expect(plan).toHaveLength(1);
    expect(plan[0].key).toBe('idx_cats_rarity_order');
    expect(plan[0].Extra).not.toContain('filesort');
  });

  it('a category gallery sorted by rarity (RARITY_ORDER) walks idx_cats_category_rarity_order without a filesort', async () => {
    const plan = await explain(
      drizzle.db.select({ catNumber: cats.catNumber }).from(cats).where(sql`${cats.category} in (${CATEGORY})`)
        .orderBy(...RARITY_ORDER).limit(48).offset(0),
    );
    expect(plan).toHaveLength(1);
    expect(plan[0].key).toBe('idx_cats_category_rarity_order');
    expect(plan[0].Extra).not.toContain('filesort');
  });
});

/** Inline `?` placeholders as SQL literals (numbers and strings only), for EXPLAIN. */
function mysqlInline(text: string, params: unknown[]): string {
  let i = 0;
  return text.replace(/\?/g, () => {
    const p = params[i++];
    if (typeof p === 'number') return String(p);
    if (typeof p === 'string') return `'${p.replace(/'/g, "''")}'`;
    throw new Error(`unsupported EXPLAIN parameter ${String(p)}`);
  });
}
