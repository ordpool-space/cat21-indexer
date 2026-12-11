/**
 * @test-kind unit
 * Real:   CatsService.searchCatNumbers, ExpiringCache, CacheService, searchFiltersKey
 * Faked:  Drizzle db -> a query chain per select() that counts every query and answers by its terminal call
 *         (groupBy: facet rows, offset: the page, otherwise a COUNT row)
 * Proves: one uncached search runs the COUNT, the page and the facet queries; the same search within 60 s runs none;
 *         another page of the same filters runs the page query alone; a permuted value list hits the same entry;
 *         concurrent identical searches share one load; after 60 s the search loads again; a failed load is not cached;
 *         a page that starts past the last indexed cat runs no page query, on search and on the rarity-sorted numbers
 */
import { CacheService } from '../shared/cache/cache.service';
import { CatsService, SEARCH_CACHE_TTL_MS, searchFiltersKey, type SearchFilters } from './cats.service';

/** Facet queries one search dispatches: ten column facets, genesis, three rarity ceilings. */
const FACET_QUERIES = 10 + 1 + 3;

function countingDb(opts: { failNext?: { value: boolean } } = {}) {
  const queries: string[] = [];
  const db = {
    select: jest.fn(() => {
      let kind = 'count';
      const chain: Record<string, unknown> = {};
      for (const m of ['from', 'where', 'orderBy', 'limit']) chain[m] = () => chain;
      chain.groupBy = () => { kind = 'facet'; return chain; };
      chain.offset = () => { kind = 'page'; return chain; };
      chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
        queries.push(kind);
        if (opts.failNext?.value) { opts.failNext.value = false; return reject(new Error('db down')); }
        if (kind === 'page') return resolve([{ catNumber: 42 }, { catNumber: 7 }]);
        if (kind === 'facet') return resolve([{ value: 'Red', count: 3 }]);
        return resolve([{ count: 2 }]);
      };
      return chain;
    }),
  };
  return { db, queries };
}

function serviceWith(db: unknown): CatsService {
  const cache = new CacheService();
  cache.setTotals(100, 99); // totals primed: ensureTotalsPrimed issues no query
  return new CatsService({ db } as never, cache, { getSyncHealth: () => ({}) } as never);
}

const RED: SearchFilters = { eyes: ['Red', 'Blue'], category: ['sub10k'] };

describe('CatsService.searchCatNumbers: 60 s search cache', () => {
  afterEach(() => jest.useRealTimers());

  it('an uncached search runs the COUNT, the page query and every facet query', async () => {
    const { db, queries } = countingDb();
    const result = await serviceWith(db).searchCatNumbers(RED, 48, 1);
    expect(queries.filter((q) => q === 'count')).toHaveLength(1 + 3); // total + three rarity ceilings
    expect(queries.filter((q) => q === 'page')).toHaveLength(1);
    expect(queries.filter((q) => q === 'facet')).toHaveLength(FACET_QUERIES - 3);
    expect(result).toMatchObject({ catNumbers: [42, 7], total: 2, currentPage: 1, itemsPerPage: 48 });
  });

  it('the same search within 60 s runs no query and returns the same answer', async () => {
    jest.useFakeTimers();
    const { db, queries } = countingDb();
    const service = serviceWith(db);
    const first = await service.searchCatNumbers(RED, 48, 1);
    const before = queries.length;
    jest.advanceTimersByTime(SEARCH_CACHE_TTL_MS - 1);
    expect(await service.searchCatNumbers(RED, 48, 1)).toEqual(first);
    expect(queries.length).toBe(before);
  });

  it('another page of the same filters runs the page query alone', async () => {
    const { db, queries } = countingDb();
    const service = serviceWith(db);
    await service.searchCatNumbers(RED, 48, 1);
    const before = queries.length;
    await service.searchCatNumbers(RED, 48, 2);
    expect(queries.slice(before)).toEqual(['page']);
  });

  it('another sort of the same filters runs the page query alone', async () => {
    const { db, queries } = countingDb();
    const service = serviceWith(db);
    await service.searchCatNumbers(RED, 48, 1, 'newest');
    const before = queries.length;
    await service.searchCatNumbers(RED, 48, 1, 'rarity');
    expect(queries.slice(before)).toEqual(['page']);
  });

  it('the same values in another order hit the same entry', async () => {
    const { db, queries } = countingDb();
    const service = serviceWith(db);
    await service.searchCatNumbers(RED, 48, 1);
    const before = queries.length;
    await service.searchCatNumbers({ category: ['sub10k'], eyes: ['Blue', 'Red', 'Blue'] }, 48, 1);
    expect(queries.length).toBe(before);
  });

  it('concurrent identical searches share one load', async () => {
    const { db, queries } = countingDb();
    const service = serviceWith(db);
    await Promise.all([1, 2, 3, 4, 5].map(() => service.searchCatNumbers(RED, 48, 1)));
    expect(queries).toHaveLength(1 + 1 + FACET_QUERIES);
  });

  it('after 60 s the search loads again', async () => {
    jest.useFakeTimers();
    const { db, queries } = countingDb();
    const service = serviceWith(db);
    await service.searchCatNumbers(RED, 48, 1);
    const before = queries.length;
    jest.advanceTimersByTime(SEARCH_CACHE_TTL_MS);
    await service.searchCatNumbers(RED, 48, 1);
    expect(queries.length - before).toBe(1 + 1 + FACET_QUERIES);
  });

  it('a failed load is not cached: the next search queries again and succeeds', async () => {
    const failNext = { value: true };
    const { db, queries } = countingDb({ failNext });
    const service = serviceWith(db);
    await expect(service.searchCatNumbers(RED, 48, 1)).rejects.toThrow('db down');
    const before = queries.length;
    const result = await service.searchCatNumbers(RED, 48, 1);
    // The COUNT failed, so total and facets load again; the page query succeeded and stays cached.
    expect(queries.slice(before).filter((q) => q === 'page')).toHaveLength(0);
    expect(queries.length - before).toBe(1 + FACET_QUERIES);
    expect(result).toMatchObject({ catNumbers: [42, 7], total: 2 });
  });
});

describe('currentPage past the last cat costs no query', () => {
  it('search: the last page with cats queries, the page after it does not', async () => {
    const { db, queries } = countingDb();
    const service = serviceWith(db); // 100 cats indexed
    await service.searchCatNumbers(RED, 48, 3); // offset 96 < 100
    expect(queries.filter((q) => q === 'page')).toHaveLength(1);
    const before = queries.length;
    const past = await service.searchCatNumbers(RED, 48, 4); // offset 144 >= 100
    expect(queries.slice(before)).toEqual([]);
    expect(past).toMatchObject({ catNumbers: [], total: 2, currentPage: 4 });
    const far = await service.searchCatNumbers(RED, 48, 1e15);
    expect(queries.slice(before)).toEqual([]);
    expect(far.catNumbers).toEqual([]);
  });

  it('cats/numbers?sort=rarity: the page after the last cat runs no query', async () => {
    const { db, queries } = countingDb();
    const service = serviceWith(db);
    expect(await service.getCatNumbers(48, 3, 'rarity')).toMatchObject({ catNumbers: [42, 7], total: 100 });
    expect(queries).toEqual(['page']);
    expect(await service.getCatNumbers(48, 4, 'rarity')).toEqual({ catNumbers: [], total: 100, currentPage: 4, itemsPerPage: 48 });
    expect(queries).toEqual(['page']);
  });
});

describe('searchFiltersKey', () => {
  it('is the same for permuted and repeated values, and differs per field', () => {
    expect(searchFiltersKey({ eyes: ['Red', 'Blue'] })).toBe(searchFiltersKey({ eyes: ['Blue', 'Red', 'Red'] }));
    expect(searchFiltersKey({ eyes: ['Red'] })).toBe('eyes=Red');
    expect(searchFiltersKey({ eyes: ['Red'] })).not.toBe(searchFiltersKey({ crown: ['Red'] }));
    expect(searchFiltersKey({})).toBe('');
    expect(searchFiltersKey({ eyes: [] })).toBe('');
  });
});
