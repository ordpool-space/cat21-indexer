import { Injectable, Logger } from '@nestjs/common';
import { and, count, desc, eq, inArray, lte, max, sql, sum, type SQL } from 'drizzle-orm';
import { type MySqlColumn } from 'drizzle-orm/mysql-core';
import { Cat21ParserService } from 'ordpool-parser';
import { BUILD_COMMIT } from '../../build-commit';
import { renderFontsReady } from '../../render-fonts';
import { CacheService } from '../shared/cache/cache.service';
import { ExpiringCache } from '../shared/cache/expiring-cache';
import { CATEGORY_RANGES } from '../shared/categories';
import { DrizzleService } from '../shared/drizzle/drizzle.service';
import { cats } from '../shared/drizzle/schema/cats';
import { QuerySlots } from '../shared/query-slots';
import { SyncService } from '../sync/sync.service';
import { CAT_SORT_VALUES, CatDto, CatNumbersPaginatedResultDto, CatSearchResultDto, CatsPaginatedResultDto, CatSort, ExtendedHealthDto, FacetCounts, HealthDto, StatusDto } from './dto/cat.dto';

/**
 * Trait filters for the cat search endpoint. Each field is a list of accepted
 * values (OR within a field). Multiple fields are AND-combined. An undefined
 * or empty field means "no filter on that trait".
 */
export interface SearchFilters {
  eyes?: string[];
  pose?: string[];
  expression?: string[];
  pattern?: string[];
  background?: string[];
  crown?: string[];
  glasses?: string[];
  category?: string[];
  gender?: string[];
  color?: string[];
  // 'genesis' / 'normal'. Translated to a boolean equality against cats.genesis.
  // Selecting both is a no-op (matches every row).
  genesis?: string[];
  // 'top10' / 'top100' / 'top1k'. Rank-ceiling within the active
  // category. Multi-select picks the broadest ceiling.
  rarity?: string[];
}

const RARITY_THRESHOLDS: Record<string, number> = {
  top10: 10,
  top100: 100,
  top1k: 1000,
};

const SYNC_STALL_SECONDS = 300;

/**
 * How long a search answer is served from memory. One uncached search costs
 * a COUNT, the page query and fifteen facet queries; within this window a
 * repeated search costs none, and a new page of the same filters costs the
 * page query alone. New cats show up in search after at most this long.
 */
export const SEARCH_CACHE_TTL_MS = 60_000;
/** Distinct filter sets (and, separately, distinct pages) kept in memory. */
export const SEARCH_CACHE_MAX_ENTRIES = 1_000;

/** Search fields in a fixed order, so the cache key does not depend on query order. */
const SEARCH_FIELDS: readonly (keyof SearchFilters)[] = [
  'eyes', 'pose', 'expression', 'pattern', 'background', 'crown',
  'glasses', 'category', 'gender', 'color', 'genesis', 'rarity',
];

/**
 * Cache key of a filter set. Values are deduplicated and sorted, because the
 * predicate is the same for `Red,Blue` and `Blue,Red` (OR within a field) and
 * for `top10,top100` and `top100,top10` (the broadest ceiling wins).
 */
export function searchFiltersKey(filters: SearchFilters): string {
  return SEARCH_FIELDS
    .map((field) => {
      const values = filters[field];
      return values && values.length > 0 ? `${field}=${[...new Set(values)].sort().join(',')}` : '';
    })
    .filter((part) => part !== '')
    .join('&');
}

/**
 * The rarity sort: unranked cats last, then `rarityRank` ascending, ties by
 * `catNumber`. Three plain columns in index order (idx_cats_rarity_order,
 * and idx_cats_category_rarity_order behind a category filter).
 */
export const RARITY_ORDER = [cats.rarityUnranked, cats.rarityRank, cats.catNumber] as const;

interface SearchSummary {
  total: number;
  facets: FacetCounts;
}

/**
 * How many queries all searches together run at a time. The rest of the pool
 * (`DB_CONNECTION_LIMIT`) stays free for the sync, the orderbook and every other
 * read, however many searches arrive.
 */
export const SEARCH_QUERY_SLOTS = 6;
/** Search queries that may wait for a slot, about 20 uncached searches; beyond that a search is answered with 503. */
export const SEARCH_QUERIES_WAITING = 300;

@Injectable()
export class CatsService {
  private readonly logger = new Logger(CatsService.name);
  private readonly startedAt = Date.now();
  // Total and facets depend on the filters only; the page also on sort and position.
  private readonly searchSummaries: ExpiringCache<string, SearchSummary>;
  private readonly searchPages: ExpiringCache<string, number[]>;
  private readonly searchSlots = new QuerySlots(SEARCH_QUERY_SLOTS, SEARCH_QUERIES_WAITING);
  private priming: Promise<void> | undefined;

  constructor(
    private readonly drizzle: DrizzleService,
    private readonly cache: CacheService,
    private readonly sync: SyncService,
  ) {
    this.searchSummaries = new ExpiringCache(SEARCH_CACHE_TTL_MS, SEARCH_CACHE_MAX_ENTRIES);
    this.searchPages = new ExpiringCache(SEARCH_CACHE_TTL_MS, SEARCH_CACHE_MAX_ENTRIES);
  }

  getHealth(): HealthDto {
    return {
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
      version: process.env.npm_package_version ?? '0.1.0',
      commit: BUILD_COMMIT,
      memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
      cache: this.cache.getStats(),
    };
  }

  async getExtendedHealth(): Promise<ExtendedHealthDto> {
    const pingStart = Date.now();
    let reachable = false;
    let latencyMs: number | null = null;
    let dbError: 'database-error' | null = null;
    try {
      await this.drizzle.db.execute(sql`SELECT 1`);
      reachable = true;
      latencyMs = Date.now() - pingStart;
    } catch (e) {
      dbError = 'database-error';
      this.logger.error('Health check: database ping failed', e);
    }

    const syncHealth = this.sync.getSyncHealth();
    const now = Date.now();
    const secondsSinceLastSuccess = syncHealth.lastSuccessAt
      ? Math.floor((now - syncHealth.lastSuccessAt.getTime()) / 1000)
      : null;
    const stalled =
      secondsSinceLastSuccess === null || secondsSinceLastSuccess > SYNC_STALL_SECONDS;

    // Whether cat images can render their text (render-fonts.ts). 'boxes'
    // means image.webp and social.png answer 503 until fonts are back.
    const imageText = (await renderFontsReady()) ? 'ok' : 'boxes';

    let status: 'ok' | 'degraded' | 'down';
    if (!reachable) {
      status = 'down';
    } else if (stalled || imageText === 'boxes') {
      status = 'degraded';
    } else {
      status = 'ok';
    }

    return {
      status,
      timestamp: new Date().toISOString(),
      uptimeSec: Math.floor((now - this.startedAt) / 1000),
      version: process.env.npm_package_version ?? '0.1.0',
      memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
      database: { reachable, latencyMs, error: dbError },
      imageText,
      sync: {
        lastSuccessAt: syncHealth.lastSuccessAt?.toISOString() ?? null,
        lastErrorAt: syncHealth.lastErrorAt?.toISOString() ?? null,
        lastError: syncHealth.lastError,
        secondsSinceLastSuccess,
        stalled,
      },
      cache: this.cache.getStats(),
    };
  }

  async getStatus(): Promise<StatusDto> {
    await this.ensureTotalsPrimed();
    return {
      totalCats: this.cache.getTotalCatCount(),
      lastSyncedCatNumber: this.cache.getLastSyncedCatNumber(),
      proofOfCatWork: this.cache.getProofOfCatWork(),
    };
  }

  async getCatByNumber(catNumber: number): Promise<CatDto | null> {
    // Prime totals so mapToDto's categoryPopulation() has a usable
    // lastSyncedCatNumber. Cheap after the first call (cache hit).
    await this.ensureTotalsPrimed();

    const cached = this.cache.getCachedCat(catNumber);
    if (cached) return cached;

    return this.readCat(eq(cats.catNumber, catNumber));
  }

  async getCatByTxHash(txHash: string): Promise<CatDto | null> {
    await this.ensureTotalsPrimed();

    const catNumber = this.cache.getCachedCatNumberByTxHash(txHash);
    if (catNumber !== undefined) {
      const cached = this.cache.getCachedCat(catNumber);
      if (cached) return cached;
    }

    return this.readCat(eq(cats.txHash, txHash));
  }

  /** The one cat `where` names, from the database, kept in the cache. */
  private async readCat(where: SQL): Promise<CatDto | null> {
    const [cat] = await this.readCats(where);
    return cat ?? null;
  }

  /** The cats `where` names, from the database, kept in the cache. */
  private readCats(where: SQL): Promise<CatDto[]> {
    return this.cache.readAndKeep(
      async () => (await this.drizzle.db.select().from(cats).where(where)).map((row) => this.mapToDto(row)),
      (found) => found.forEach((cat) => this.cache.setCachedCat(cat)),
    );
  }

  async getCats(
    itemsPerPage: number,
    currentPage: number,
  ): Promise<CatsPaginatedResultDto> {
    // Ensure we know the total before computing page boundaries.
    await this.ensureTotalsPrimed();

    const catNumbers = this.cache.computeCatNumbersForPage(itemsPerPage, currentPage);
    const total = this.cache.getTotalCatCount();

    if (catNumbers.length === 0) {
      return { cats: [], total, currentPage, itemsPerPage };
    }

    // Cache-first lookup: find which cat numbers are missing.
    const catsFromCache = new Map<number, CatDto>();
    const missingNumbers: number[] = [];
    for (const n of catNumbers) {
      const cached = this.cache.getCachedCat(n);
      if (cached) {
        catsFromCache.set(n, cached);
      } else {
        missingNumbers.push(n);
      }
    }

    // Batch-fetch ONLY misses.
    if (missingNumbers.length > 0) {
      for (const cat of await this.readCats(inArray(cats.catNumber, missingNumbers))) catsFromCache.set(cat.catNumber, cat);
    }

    // Assemble in page order (DESC by catNumber, as given by computeCatNumbersForPage).
    const dtos = catNumbers
      .map((n) => catsFromCache.get(n))
      .filter((c): c is CatDto => c !== undefined);

    return {
      cats: dtos,
      total,
      currentPage,
      itemsPerPage,
    };
  }

  async getCatNumbers(
    itemsPerPage: number,
    currentPage: number,
    sort: CatSort = 'newest',
  ): Promise<CatNumbersPaginatedResultDto> {
    // Ensure we know the total before computing page boundaries.
    await this.ensureTotalsPrimed();
    const total = this.cache.getTotalCatCount();

    // Newest-first uses the in-memory shortcut (no DB hop). Rarity sort
    // hits the DB and orders by rarityRank ASC — across categories, that
    // means "rank 1 of each band" floats up first (cat #0 from sub1,
    // then the rank-1 from sub1k, sub10k, ...), then rank 2, then 3.
    // Tie-break by catNumber so the order is deterministic. Cats whose
    // rarity hasn't been computed yet (NULL rank) sort last, through the
    // stored `rarity_unranked` column; idx_cats_rarity_order serves the
    // whole ORDER BY, so a page is an index walk, not a sort.
    if (sort === 'rarity') {
      const offset = (currentPage - 1) * itemsPerPage;
      // Past the last cat: empty without a query (caps a deep OFFSET).
      if (offset >= total) {
        return { catNumbers: [], total, currentPage, itemsPerPage };
      }
      const rows = await this.drizzle.db
        .select({ catNumber: cats.catNumber })
        .from(cats)
        .orderBy(...RARITY_ORDER)
        .limit(itemsPerPage)
        .offset(offset);
      return {
        catNumbers: rows.map((r) => r.catNumber),
        total,
        currentPage,
        itemsPerPage,
      };
    }

    const catNumbers = this.cache.computeCatNumbersForPage(itemsPerPage, currentPage);
    return {
      catNumbers,
      total,
      currentPage,
      itemsPerPage,
    };
  }

  /**
   * Trait search. Returns paginated cat numbers matching the filter set.
   *
   * Each filter value list is OR-combined within the field; fields are
   * AND-combined across the query. Empty filter (no fields set) is allowed
   * and returns the full result set sorted newest-first — same shape as
   * `getCatNumbers`, just without the in-memory shortcut.
   *
   * The shortcut path (in-memory cat number range) used by `getCatNumbers`
   * is intentionally not reused: filter combinations partition the result
   * set differently each time, so the cache wouldn't help.
   */
  async searchCatNumbers(
    filters: SearchFilters,
    itemsPerPage: number,
    currentPage: number,
    sort: CatSort = 'newest',
  ): Promise<CatSearchResultDto> {
    // categoryTotal reads from the synced-cat-number cache. Prime it on
    // cold cache so the very first request to /cats/search returns a
    // useful "of M" number instead of 0.
    await this.ensureTotalsPrimed();

    const where = buildSearchWhere(filters);
    // A page that starts past the last indexed cat is empty for every
    // filter set, so it is answered without a query. That caps what a
    // deep `currentPage` (an OFFSET the database has to walk) can cost.
    const offset = (currentPage - 1) * itemsPerPage;
    const filtersKey = searchFiltersKey(filters);

    // Rarity sort: within a category, rarityRank is a strict total order
    // (lower = rarer, tiebreaker pins cat-number). Across categories, ranks
    // aren't comparable, but search always pins exactly one category so
    // we get a meaningful rarest-first list. NULL ranks (rarity not yet
    // computed) sort last via the stored `rarity_unranked` column, which
    // idx_cats_category_rarity_order serves in index order.
    const orderClause = sort === 'rarity'
      ? RARITY_ORDER
      : [desc(cats.catNumber)] as const;

    // Summary (total + facets) and page in parallel, each from its own
    // cache. Facets fan out into one query per dimension; see searchFacets
    // for the per-dimension shape.
    const [summary, catNumbers] = await Promise.all([
      this.searchSummaries.getOrLoad(filtersKey, async () => {
        const [[totalRow], facets] = await Promise.all([
          this.searchSlots.run(() => this.drizzle.db.select({ count: count() }).from(cats).where(where)),
          this.searchFacets(filters),
        ]);
        return { total: totalRow.count, facets };
      }),
      this.searchPages.getOrLoad(`${filtersKey}|${sort}|${itemsPerPage}|${currentPage}`, async () => {
        if (offset >= this.cache.getTotalCatCount()) return [];
        const rows = await this.searchSlots.run(() => this.drizzle.db
          .select({ catNumber: cats.catNumber })
          .from(cats)
          .where(where)
          .orderBy(...orderClause)
          .limit(itemsPerPage)
          .offset(offset));
        return rows.map((r) => r.catNumber);
      }),
    ]);

    // `categoryTotal` is the unfiltered drop size of the active category.
    // Frontend uses it for "X of Y cats" and to hide rarity ceilings that
    // exceed the band size (e.g. top1k chip on sub1k).
    const single = filters.category?.length === 1 ? filters.category[0] : null;
    const categoryTotal = single ? categoryPopulation(single, this.cache.getLastSyncedCatNumber()) : null;

    return {
      catNumbers,
      total: summary.total,
      currentPage,
      itemsPerPage,
      facets: summary.facets,
      categoryTotal,
    };
  }

  /**
   * Compute facet counts for every filter dimension. For each dimension
   * D, the count for value V is "how many cats match if the user added
   * (D = V) to their current selection". The trick: when computing
   * dimension D's facet, apply every filter EXCEPT D. That way the user
   * can still toggle within D — picking color=red doesn't hide the
   * other color chips, but it DOES filter every other dimension to
   * cats that match color=red.
   *
   * One query per dimension, as many at a time as the search has slots
   * (`SEARCH_QUERY_SLOTS`).
   */
  async searchFacets(filters: SearchFilters): Promise<FacetCounts> {
    const columnFacets: { key: keyof SearchFilters; column: MySqlColumn }[] = [
      { key: 'eyes',       column: cats.laserEyes },
      { key: 'pose',       column: cats.designPose },
      { key: 'expression', column: cats.designExpression },
      { key: 'pattern',    column: cats.designPattern },
      { key: 'background', column: cats.background },
      { key: 'crown',      column: cats.crown },
      { key: 'glasses',    column: cats.glasses },
      { key: 'color',      column: cats.dominantColorCategory },
      { key: 'gender',     column: cats.gender },
      { key: 'category',   column: cats.category },
    ];

    const columnPromises = columnFacets.map(async ({ key, column }) => {
      const where = buildSearchWhere({ ...filters, [key]: undefined });
      const rows = await this.searchSlots.run(() => this.drizzle.db
        .select({ value: column, count: count() })
        .from(cats)
        .where(where)
        .groupBy(column));
      const counts: Record<string, number> = {};
      for (const r of rows) {
        if (r.value !== null && r.value !== '') counts[r.value as string] = r.count;
      }
      return [key, counts] as const;
    });

    // genesis: two boolean groups, mapped back to the URL values.
    const genesisPromise = (async (): Promise<readonly [string, Record<string, number>]> => {
      const where = buildSearchWhere({ ...filters, genesis: undefined });
      const rows = await this.searchSlots.run(() => this.drizzle.db
        .select({ value: cats.genesis, count: count() })
        .from(cats)
        .where(where)
        .groupBy(cats.genesis));
      const counts: Record<string, number> = {};
      for (const r of rows) counts[r.value ? 'genesis' : 'normal'] = r.count;
      return ['genesis', counts] as const;
    })();

    // rarity: three rank-ceiling counts (top10 ≤ 10, top100 ≤ 100,
    // top1k ≤ 1000), applying every filter except rarity itself.
    const rarityPromise = (async (): Promise<readonly [string, Record<string, number>]> => {
      const baseWhere = buildSearchWhere({ ...filters, rarity: undefined });
      const entries = await Promise.all(
        Object.entries(RARITY_THRESHOLDS).map(async ([label, threshold]) => {
          const clause = baseWhere
            ? and(baseWhere, lte(cats.rarityRank, threshold))
            : lte(cats.rarityRank, threshold);
          const [row] = await this.searchSlots.run(() => this.drizzle.db
            .select({ count: count() })
            .from(cats)
            .where(clause));
          return [label, row?.count ?? 0] as const;
        }),
      );
      return ['rarity', Object.fromEntries(entries)] as const;
    })();

    const all = await Promise.all([...columnPromises, genesisPromise, rarityPromise]);
    return Object.fromEntries(all);
  }

  /**
   * Return one random cat number matching the supplied filters, or `null`
   * if nothing matches. Uses `LIMIT 1 OFFSET FLOOR(RAND()*N)` instead of
   * `ORDER BY RAND()` so MariaDB never has to materialize-and-sort the
   * filtered set — important once the table grows past a few thousand rows.
   */
  async randomCatNumber(filters: SearchFilters): Promise<number | null> {
    const where = buildSearchWhere(filters);
    const [countRow] = await this.searchSlots.run(() => this.drizzle.db
      .select({ count: count() })
      .from(cats)
      .where(where));
    if (countRow.count === 0) return null;
    const offset = Math.floor(Math.random() * countRow.count);
    const [row] = await this.searchSlots.run(() => this.drizzle.db
      .select({ catNumber: cats.catNumber })
      .from(cats)
      .where(where)
      .limit(1)
      .offset(offset));
    return row?.catNumber ?? null;
  }

  /**
   * On cold start, one DB query primes totals and Proof of Cat Work, shared by
   * every request that arrives meanwhile.
   * Subsequent calls use cached values (maintained by sync notifications).
   */
  private ensureTotalsPrimed(): Promise<void> {
    if (this.cache.hasTotals()) return Promise.resolve();
    this.priming ??= this.primeTotals().finally(() => { this.priming = undefined; });
    return this.priming;
  }

  private async primeTotals(): Promise<void> {
    await this.cache.readAndKeep(
      () => this.drizzle.db
        .select({
          totalCats: count(),
          lastSyncedCatNumber: max(cats.catNumber),
          proofOfCatWork: sum(cats.fee),
        })
        .from(cats),
      ([result]) => {
        this.cache.setTotals(result.totalCats, result.lastSyncedCatNumber ?? -1);
        this.cache.setProofOfCatWork(Number(result.proofOfCatWork ?? 0));
      },
    );
  }

  /**
   * Find the cat closest to each requested fee rate. Used by the color
   * debug page to anchor every fee-rate row to a real minted cat.
   *
   * For each rate: the cat with the smallest |feeRate - rate| within a
   * ±0.5 sat/vB window (so we don't pull cats from across the easter-egg
   * boundaries at 69/70 or 420/421). Rates with no cat in window come back as
   * `null`.
   *
   * All rates travel in one statement, so a request takes one connection of the
   * pool however many rates it names. Per rate it reads the next cat below and
   * the next one above from idx_cats_feerate, one row each: the time does not
   * depend on how many cats paid about that rate.
   *
   * Returns rates in the same order as the input.
   */
  async findSamplesByFeeRate(rates: number[]): Promise<{ feeRate: number; catNumber: number | null }[]> {
    if (rates.length === 0) return [];
    const tolerance = 0.5;
    const neighbours = rates.flatMap((rate, i) => [
      sql`(SELECT ${i} AS i, ${cats.catNumber} AS catNumber, ${cats.feeRate} AS feeRate FROM ${cats}
        WHERE ${cats.feeRate} >= ${rate - tolerance} AND ${cats.feeRate} <= ${rate} ORDER BY ${cats.feeRate} DESC LIMIT 1)`,
      sql`(SELECT ${i} AS i, ${cats.catNumber} AS catNumber, ${cats.feeRate} AS feeRate FROM ${cats}
        WHERE ${cats.feeRate} > ${rate} AND ${cats.feeRate} < ${rate + tolerance} ORDER BY ${cats.feeRate} LIMIT 1)`,
    ]);
    const [rows] = (await this.drizzle.db.execute(sql.join(neighbours, sql` UNION ALL `))) as unknown as
      [{ i: number; catNumber: number; feeRate: number }[]];
    const nearest = new Map<number, { catNumber: number; distance: number }>();
    for (const row of rows) {
      const i = Number(row.i);
      const distance = Math.abs(row.feeRate - rates[i]);
      if (distance < (nearest.get(i)?.distance ?? Infinity)) nearest.set(i, { catNumber: row.catNumber, distance });
    }
    return rates.map((feeRate, i) => ({ feeRate, catNumber: nearest.get(i)?.catNumber ?? null }));
  }

  /**
   * The SVG of the cat with this number and block, or null when the database
   * holds no such cat (any more): a caller that keeps the image under the block
   * never gets the art of another one.
   */
  async getCatSvg(catNumber: number, blockHash: string): Promise<string | null> {
    // SVGs are cached at Cloudflare edge (1 year, immutable).
    // No in-memory cache needed here.
    const [row] = await this.drizzle.db
      .select({
        txHash: cats.txHash,
        weight: cats.weight,
        fee: cats.fee,
        blockHash: cats.blockHash,
      })
      .from(cats)
      .where(and(eq(cats.catNumber, catNumber), eq(cats.blockHash, blockHash)));

    if (!row) return null;

    const parsed = Cat21ParserService.parse({
      txid: row.txHash,
      locktime: 21,
      weight: row.weight,
      fee: row.fee,
      status: { block_hash: row.blockHash },
    });

    return parsed?.getImage() ?? null;
  }

  private mapToDto(row: typeof cats.$inferSelect): CatDto {
    return {
      id: row.id,
      catNumber: row.catNumber,
      txHash: row.txHash,
      blockHash: row.blockHash,
      blockHeight: row.blockHeight,
      mintedAt: row.mintedAt.toISOString(),
      mintedBy: row.mintedBy,
      fee: row.fee,
      weight: row.weight,
      size: row.size,
      feeRate: row.feeRate,
      sat: row.sat,
      value: row.value,
      category: row.category,
      genesis: row.genesis,
      catColors: row.catColors,
      gender: row.gender,
      designIndex: row.designIndex,
      designPose: row.designPose,
      designExpression: row.designExpression,
      designPattern: row.designPattern,
      designFacing: row.designFacing,
      laserEyes: row.laserEyes,
      background: row.background,
      backgroundColors: row.backgroundColors,
      crown: row.crown,
      glasses: row.glasses,
      glassesColors: row.glassesColors,
      rarityBits: row.rarityBits,
      rarityRank: row.rarityRank,
      rarityCategoryTotal: categoryPopulation(row.category, this.cache.getLastSyncedCatNumber()),
    };
  }
}

/**
 * How many cats are currently in this category. Closed categories
 * return their fixed drop size (sub1 = 1, sub1k = 999, etc.); open
 * categories return how many have minted so far. Pairs with
 * `rarityRank` so the detail page can render "rank N of M".
 *
 * Computed purely from the category name + the latest synced cat
 * number — no extra DB query needed.
 */
function categoryPopulation(category: string, lastSynced: number): number | null {
  const range = CATEGORY_RANGES[category];
  if (!range) return null;
  const [min, max, full] = range;
  if (lastSynced < min) return 0;
  if (lastSynced >= max) return full; // category is closed
  return lastSynced - min + 1;        // open category, partial fill
}

/**
 * Translates `SearchFilters` into a Drizzle WHERE expression. Each filter
 * field is OR-combined internally; fields are AND-combined together.
 * Returns `undefined` for an empty filter (caller passes `undefined` to
 * `.where()` for no predicate). Exported for unit testing.
 */
export function buildSearchWhere(filters: SearchFilters): SQL | undefined {
  const clauses: SQL[] = [];

  if (filters.eyes?.length) clauses.push(inArray(cats.laserEyes, filters.eyes));
  if (filters.pose?.length) clauses.push(inArray(cats.designPose, filters.pose));
  if (filters.expression?.length) clauses.push(inArray(cats.designExpression, filters.expression));
  if (filters.pattern?.length) clauses.push(inArray(cats.designPattern, filters.pattern));
  if (filters.background?.length) clauses.push(inArray(cats.background, filters.background));
  if (filters.crown?.length) clauses.push(inArray(cats.crown, filters.crown));
  if (filters.glasses?.length) clauses.push(inArray(cats.glasses, filters.glasses));
  if (filters.color?.length) clauses.push(inArray(cats.dominantColorCategory, filters.color));

  if (filters.gender?.length) clauses.push(inArray(cats.gender, filters.gender));

  if (filters.category?.length) {
    clauses.push(inArray(cats.category, filters.category));
  }

  // ORIGIN trait: 'genesis' / 'normal' → boolean equality. Both selected
  // means every cat matches — skip the clause entirely in that case.
  if (filters.genesis?.length) {
    const wantsGenesis = filters.genesis.includes('genesis');
    const wantsNormal  = filters.genesis.includes('normal');
    if (wantsGenesis && !wantsNormal) clauses.push(eq(cats.genesis, true));
    else if (wantsNormal && !wantsGenesis) clauses.push(eq(cats.genesis, false));
    // both → no-op (matches everything)
  }

  // RARITY rank ceiling. Multi-select OR semantics = the broadest
  // ceiling wins (top10 ∪ top100 = top100). `null` ranks (cats whose
  // backfill hasn't completed) never match — lte(NULL, N) is unknown,
  // SQL treats unknown as false.
  if (filters.rarity?.length) {
    const thresholds = filters.rarity
      .map((v) => RARITY_THRESHOLDS[v])
      .filter((t): t is number => t !== undefined);
    if (thresholds.length > 0) {
      clauses.push(lte(cats.rarityRank, Math.max(...thresholds)));
    }
  }

  if (clauses.length === 0) return undefined;
  if (clauses.length === 1) return clauses[0];
  return and(...clauses);
}
