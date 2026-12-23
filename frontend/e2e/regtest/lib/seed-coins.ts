import { expect } from '@playwright/test';
import * as sdk from 'ordpool-sdk/e2e';

/** Whether an ord has indexed the coin, sat ranges included; what it answered instead, for the failure message. */
async function answerOf(ordUrl: string, outpoint: string): Promise<string> {
  const res = await fetch(`${ordUrl}/output/${outpoint}`, { headers: { Accept: 'application/json' } });
  if (!res.ok) return `HTTP ${res.status}`;
  const { indexed, sat_ranges } = await res.json() as { indexed?: boolean; sat_ranges?: unknown[] | null };
  return indexed === true && Array.isArray(sat_ranges) && sat_ranges.length > 0 ? 'indexed' : `indexed ${indexed}, sat_ranges ${JSON.stringify(sat_ranges)}`;
}

/**
 * The SDK's seeding helpers, each followed by a wait until BOTH ords have the
 * chain's tip and answer for the coin. The page asks stock ord and cat21-ord
 * about a coin, and a coin one of them has not indexed yet counts as not
 * checked: the page then rightly refuses to pick it. The helpers themselves
 * wait for only one of the two.
 */
function thenBothOrds<A extends unknown[], R extends { txid: string; vout: number }>(seed: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return async (...args) => {
    const seeded = await seed(...args);
    const tip = Number(sdk.rpc('getblockcount').trim());
    await Promise.all([sdk.waitForOrdSync(tip), sdk.waitForOrdStockSync(tip)]);
    const outpoint = `${seeded.txid}:${seeded.vout}`;
    const urls = sdk.regtestServiceUrls();
    await expect.poll(
      async () => ({ cat21Ord: await answerOf(urls.ord, outpoint), stockOrd: await answerOf(urls.ordStock, outpoint) }),
      { message: `both ords answer for the seeded coin ${outpoint}` },
    ).toEqual({ cat21Ord: 'indexed', stockOrd: 'indexed' });
    return seeded;
  };
}

export const seedListedCat = thenBothOrds(sdk.seedListedCat);
export const seedDirtyCoin = thenBothOrds(sdk.seedDirtyCoin);
export const seedInscribedCoin = thenBothOrds(sdk.seedInscribedCoin);
export const seedRuneCoin = thenBothOrds(sdk.seedRuneCoin);
export const seedRareSatCoin = thenBothOrds(sdk.seedRareSatCoin);
export const seedPalindromeCoin = thenBothOrds(sdk.seedPalindromeCoin);
