import { count, desc, gt, lte, max, min } from 'drizzle-orm';

import type { DrizzleService } from '../shared/drizzle/drizzle.service';
import { cats } from '../shared/drizzle/schema/cats';
import type { OrdClientService } from './ord-client.service';

/**
 * How many heights below the newest stored cat are compared with cat21-ord on
 * every sync. cat21-ord itself can roll back at most this far: it keeps 2
 * savepoints, one every 10 blocks (`max_savepoints`, `savepoint_interval`).
 */
export const CHECKED_HEIGHTS = 20;

/** Why a sync run stopped, as the public health answer names it. The message goes to the log only. */
export const SYNC_ERROR_CODES = ['ord-unavailable', 'cat-unreadable', 'database-error', 'reorg-too-deep', 'unexpected'] as const;
export type SyncErrorCode = (typeof SYNC_ERROR_CODES)[number];

/** Ends a sync run with the code to report. */
export class SyncStop extends Error {
  constructor(readonly code: SyncErrorCode, message: string) {
    super(message);
  }
}

/** The stored cats that no longer match the chain. */
export interface ReplacedCats {
  /** The lowest cat number to replace; every stored cat from here on goes. */
  from: number;
  /** The lowest height whose block was replaced, and the hash cat21-ord names for it now. */
  height: number;
  hash: string;
  /** Stored cats at or below this height match and are never touched. */
  floor: number;
}

/** cat21-ord's block hash at `height`; a hash it cannot name says nothing about the stored one, so the run ends. */
export async function readBlockHash(ord: Pick<OrdClientService, 'getBlockHash'>, height: number): Promise<string> {
  const hash = await ord.getBlockHash(height);
  if (hash === 'unknown') throw new SyncStop('ord-unavailable', `cat21-ord names no block hash for height ${height}`);
  return hash;
}

/**
 * Compare the blocks of the newest stored cats with cat21-ord. Equal hashes
 * mean equal blocks, so equal cats under equal numbers. Null when all match.
 *
 * Checked are all heights with stored cats among the last `CHECKED_HEIGHTS`,
 * plus the next one below them. That lowest one must match: if it does not, the
 * chain was replaced deeper than cat21-ord can follow, and the run stops.
 *
 * The replaced cats start at the lowest number of a mismatching block, not at
 * its height: a new cat can sit in a lower block that held none, and then takes
 * over that number.
 */
export async function findReplacedCats(
  drizzle: Pick<DrizzleService, 'db'>,
  ord: Pick<OrdClientService, 'getBlockHash' | 'getBlockHeight'>,
): Promise<ReplacedCats | null> {
  const [newest] = await drizzle.db.select({ height: max(cats.blockHeight) }).from(cats);
  if (newest.height === null) return null;
  const floor = newest.height - CHECKED_HEIGHTS;
  const blocks = await drizzle.db
    .select({ height: cats.blockHeight, hash: cats.blockHash, from: min(cats.catNumber), cats: count() })
    .from(cats)
    .where(gt(cats.blockHeight, floor))
    .groupBy(cats.blockHeight, cats.blockHash);
  const [below] = await drizzle.db
    .select({ height: cats.blockHeight, hash: cats.blockHash })
    .from(cats)
    .where(lte(cats.blockHeight, floor))
    .orderBy(desc(cats.blockHeight))
    .limit(1);

  const ordHeight = await ord.getBlockHeight();
  if (ordHeight === 'unknown' || ordHeight < newest.height) {
    throw new SyncStop('ord-unavailable', `cat21-ord is at height ${ordHeight}, the newest stored cat at ${newest.height}`);
  }
  const heights = [...new Set([...blocks, ...(below ? [below] : [])].map((b) => b.height))];
  const now = new Map(await Promise.all(heights.map(async (h) => [h, await readBlockHash(ord, h)] as const)));

  const replaced = blocks.filter((b) => b.hash !== now.get(b.height));
  if (below && below.hash !== now.get(below.height)) {
    throw new SyncStop('reorg-too-deep', `the block of the stored cats at height ${below.height} was replaced, deeper than ${CHECKED_HEIGHTS} heights`);
  }
  if (replaced.length === 0) return null;
  const height = Math.min(...replaced.map((b) => b.height));
  return { from: Math.min(...replaced.map((b) => b.from ?? 0)), height, hash: now.get(height) as string, floor };
}
