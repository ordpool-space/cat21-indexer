import { LruMap } from './lru-map';

interface Entry<V> {
  readonly value: Promise<V>;
  readonly expiresAt: number;
}

/**
 * Bounded, time-limited cache of async results with single flight.
 *
 * - `getOrLoad(key, load)` answers from the cache while the entry is younger
 *   than `ttlMs`; otherwise it calls `load` once and caches the promise.
 * - Callers that arrive while a load is in flight share that promise, so a
 *   burst of identical requests costs one load (single flight).
 * - A rejected load is removed, never cached: the next caller loads again.
 * - At most `maxEntries` keys are kept; the least recently used goes first.
 *
 * `now` is injectable so specs can step the clock.
 */
export class ExpiringCache<K, V> {
  private readonly entries: LruMap<K, Entry<V>>;

  constructor(
    private readonly ttlMs: number,
    maxEntries: number,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.entries = new LruMap<K, Entry<V>>(maxEntries);
  }

  get size(): number {
    return this.entries.size;
  }

  getOrLoad(key: K, load: () => Promise<V>): Promise<V> {
    const hit = this.entries.get(key);
    if (hit && hit.expiresAt > this.now()) return hit.value;

    const value = load();
    const entry: Entry<V> = { value, expiresAt: this.now() + this.ttlMs };
    this.entries.set(key, entry);
    value.catch(() => {
      // Drop only our own entry: a newer load for the same key may have
      // replaced it in the meantime.
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    return value;
  }
}
