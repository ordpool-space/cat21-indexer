import type { ThrottlerStorage } from '@nestjs/throttler';

const SWEEP_EVERY_MS = 60_000;

/**
 * Request counts of the rate limits, per key (visitor and route) in a fixed
 * window that starts with the key's first request. Above the limit the key is
 * blocked for `blockDuration`; its next request after that starts a new window.
 *
 * Each key carries its own end time and nothing runs on timers, so one visitor
 * never touches the count of another. Ended windows are dropped once a minute.
 * Around the change of a window a visitor can send up to twice the limit,
 * which these budgets allow for.
 */
export class FixedWindowStorage implements ThrottlerStorage {
  private readonly windows = new Map<string, { hits: number; endsAt: number; blocked: boolean }>();
  private nextSweepAt = 0;

  async increment(key: string, ttl: number, limit: number, blockDuration: number) {
    const now = Date.now();
    this.dropEnded(now);
    let window = this.windows.get(key);
    if (!window || now >= window.endsAt) {
      window = { hits: 0, endsAt: now + ttl, blocked: false };
      this.windows.set(key, window);
    }
    if (!window.blocked && ++window.hits > limit) {
      window.blocked = true;
      window.endsAt = now + blockDuration;
    }
    const seconds = Math.ceil((window.endsAt - now) / 1000);
    return {
      totalHits: window.hits,
      timeToExpire: seconds,
      isBlocked: window.blocked,
      timeToBlockExpire: window.blocked ? seconds : 0,
    };
  }

  /** Windows held right now; ended ones count until the next sweep. */
  get size(): number {
    return this.windows.size;
  }

  private dropEnded(now: number): void {
    if (now < this.nextSweepAt) return;
    for (const [key, window] of this.windows) if (now >= window.endsAt) this.windows.delete(key);
    this.nextSweepAt = now + SWEEP_EVERY_MS;
  }
}
