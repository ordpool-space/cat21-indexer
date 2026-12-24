/**
 * @test-kind unit
 * Real:   FixedWindowStorage
 * Faked:  the clock
 * Proves: each key counts on its own, whatever other keys do; a key above its limit is blocked for the block duration and
 *         starts over after it; ended windows are dropped
 */
import { FixedWindowStorage } from './fixed-window-storage';

const MINUTE = 60_000;

describe('FixedWindowStorage', () => {
  let storage: FixedWindowStorage;
  const hit = (key: string, limit = 5) => storage.increment(key, MINUTE, limit, MINUTE);

  beforeEach(() => {
    jest.useFakeTimers({ now: 1_795_000_000_000 });
    storage = new FixedWindowStorage();
  });
  afterEach(() => jest.useRealTimers());

  it('allows the limit in one window, blocks the next request and starts over when the block ends', async () => {
    // Out of step with the sweep, so the window ends by its own end time.
    await hit('earlier');
    jest.setSystemTime(Date.now() + MINUTE / 2);
    const blocked = [];
    for (let i = 0; i < 7; i++) blocked.push((await hit('a')).isBlocked);
    expect(blocked).toEqual([false, false, false, false, false, true, true]);
    expect(await hit('a')).toEqual({ totalHits: 6, timeToExpire: 60, isBlocked: true, timeToBlockExpire: 60 });

    jest.setSystemTime(Date.now() + MINUTE - 1);
    expect((await hit('a')).isBlocked).toBe(true);
    jest.setSystemTime(Date.now() + 1);
    expect(await hit('a')).toEqual({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 });
  });

  it('counts a visitor who sends one request per 61 seconds as one, while another is blocked and comes back each minute', async () => {
    for (let round = 0; round < 60; round++) {
      for (let i = 0; i < 6; i++) await hit('busy');
      expect(await hit('calm')).toEqual({ totalHits: 1, timeToExpire: 60, isBlocked: false, timeToBlockExpire: 0 });
      jest.setSystemTime(Date.now() + MINUTE + 1_000);
    }
  });

  it('drops ended windows', async () => {
    for (let i = 0; i < 100; i++) await hit(`visitor-${i}`);
    expect(storage.size).toBe(100);
    jest.setSystemTime(Date.now() + MINUTE);
    await hit('next');
    expect(storage.size).toBe(1);
  });
});
