/**
 * @test-kind unit
 * Real:   ExpiringCache, LruMap
 * Faked:  the clock -> a counter the spec steps
 * Proves: hits within the TTL, a reload at the TTL, single flight for concurrent callers, no caching of a rejection,
 *         and the LRU bound on the number of keys
 */
import { ExpiringCache } from './expiring-cache';

describe('ExpiringCache', () => {
  let t = 0;
  const now = () => t;
  beforeEach(() => { t = 1_000; });

  it('answers from the cache until the TTL is reached, then loads again', async () => {
    const cache = new ExpiringCache<string, number>(60, 10, now);
    const load = jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(2);
    expect(await cache.getOrLoad('k', load)).toBe(1);
    t += 59;
    expect(await cache.getOrLoad('k', load)).toBe(1);
    t += 1;
    expect(await cache.getOrLoad('k', load)).toBe(2);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('concurrent callers share one load', async () => {
    const cache = new ExpiringCache<string, number>(60, 10, now);
    let release: (v: number) => void = () => undefined;
    const load = jest.fn(() => new Promise<number>((r) => { release = r; }));
    const both = Promise.all([cache.getOrLoad('k', load), cache.getOrLoad('k', load)]);
    release(5);
    expect(await both).toEqual([5, 5]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('a rejected load is removed, so the next caller loads again', async () => {
    const cache = new ExpiringCache<string, number>(60, 10, now);
    const load = jest.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(3);
    await expect(cache.getOrLoad('k', load)).rejects.toThrow('boom');
    expect(cache.size).toBe(0);
    expect(await cache.getOrLoad('k', load)).toBe(3);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('keeps at most maxEntries keys, dropping the least recently used', async () => {
    const cache = new ExpiringCache<string, string>(60, 2, now);
    const load = jest.fn((k: string) => Promise.resolve(k));
    await cache.getOrLoad('a', () => load('a'));
    await cache.getOrLoad('b', () => load('b'));
    await cache.getOrLoad('a', () => load('a')); // a is now the most recent
    await cache.getOrLoad('c', () => load('c')); // evicts b
    expect(cache.size).toBe(2);
    await cache.getOrLoad('a', () => load('a'));
    await cache.getOrLoad('b', () => load('b'));
    expect(load.mock.calls.map((c) => c[0])).toEqual(['a', 'b', 'c', 'b']);
  });
});
