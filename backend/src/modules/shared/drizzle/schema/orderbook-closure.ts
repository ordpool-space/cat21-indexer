import { bigint, datetime, int, varchar } from 'drizzle-orm/mysql-core';

/**
 * Why an orderbook row left the open book. Every path that removes a row from
 * `asks` or `bids` writes one of these into the matching archive table, so
 * the archive is the complete history of the orderbook.
 *
 * - `sold`: the cat UTXO was spent by a transaction that settles THIS row
 *   (see `orderbook-settle.ts` for the exact match). `settleTxid` and
 *   `saleSats` are set.
 * - `spent`: the cat UTXO was spent by a transaction that does not match the
 *   row's settlement shape. `settleTxid` names the spending tx; `saleSats` is
 *   null, because nothing on-chain says what was paid.
 * - `cats-drift`: the UTXO is unspent but carries a different cat set than the
 *   row names.
 * - `funding-spent` (bids): a buyer funding input was spent elsewhere, so the
 *   PSBT can no longer be broadcast.
 * - `funding-replaced` (bids): a buyer funding tx that was unconfirmed at bid
 *   time can never confirm, because another tx spending one of its inputs
 *   has confirmed (an RBF replacement, or the buyer spent those coins
 *   elsewhere). The funding outpoint the PSBT names will never exist.
 * - `invalid-psbt` (bids): the stored PSBT does not parse, or no block could
 *   include it: its coins do not cover its outputs and the least fee.
 * - `cancelled`: the seller or buyer withdrew the row.
 * - `superseded`: the same seller or buyer re-posted on the same key; the new
 *   row is the open one.
 * - `unknown`: an archive row that claims no reason. No path writes it: when ord
 *   says the cat left and electrs reports the outpoint unspent, the row stays open.
 */
export const ORDERBOOK_CLOSE_REASONS = [
  'sold',
  'spent',
  'cats-drift',
  'funding-spent',
  'funding-replaced',
  'invalid-psbt',
  'cancelled',
  'superseded',
  'unknown',
] as const;

export type OrderbookCloseReason = (typeof ORDERBOOK_CLOSE_REASONS)[number];

/** What an archive row records about how its open row ended. */
export interface OrderbookClosure {
  reason: OrderbookCloseReason;
  /** The tx that spent the cat UTXO, when one is known. */
  settleTxid: string | null;
  /** What the seller was paid, only for `sold`. */
  saleSats: number | null;
  /**
   * The block that confirmed `settleTxid`, read from electrs. Null without a
   * settle tx, and null while the settle tx is unconfirmed; the archiver fills
   * it in once the tx confirms. Never the time the indexer noticed the spend.
   */
  settleBlock: { height: number; time: number } | null;
}

/**
 * Closure columns shared by `asks_archive` and `bids_archive`.
 *
 * `opened_at` is when this version of the row entered the open book (a
 * ask's `signed_at`, a bid's `created_at`, both reset by a re-post), and
 * `closed_at` when it left. Together they give the orderbook's depth and
 * spread at any past moment. `settle_block_height` / `settle_block_time`
 * (unix seconds, the block's own timestamp) place a sale on a price chart.
 */
export function closureColumns() {
  return {
    closeReason: varchar('close_reason', { length: 16, enum: ORDERBOOK_CLOSE_REASONS }).notNull(),
    settleTxid: varchar('settle_txid', { length: 64 }),
    saleSats: bigint('sale_sats', { mode: 'number' }),
    settleBlockHeight: int('settle_block_height'),
    settleBlockTime: bigint('settle_block_time', { mode: 'number' }),
    openedAt: datetime('opened_at', { mode: 'date', fsp: 3 }).notNull(),
    closedAt: datetime('closed_at', { mode: 'date', fsp: 3 })
      .notNull()
      .$defaultFn(() => new Date()),
  };
}

/** The closure of a row its own author withdrew. */
export const CANCELLED: OrderbookClosure = Object.freeze({ reason: 'cancelled', settleTxid: null, saleSats: null, settleBlock: null });

/** The closure of a row the same author re-posted on the same key. */
export const SUPERSEDED: OrderbookClosure = Object.freeze({ reason: 'superseded', settleTxid: null, saleSats: null, settleBlock: null });

/** A closure that names no settle tx (drift, funding spent, unreadable PSBT, unknown). */
export function closureWithoutSettle(reason: OrderbookCloseReason): OrderbookClosure {
  return { reason, settleTxid: null, saleSats: null, settleBlock: null };
}

/** The archive columns a closure fills, shared by both archive row builders. */
export function closureColumnValues(closure: OrderbookClosure) {
  return {
    closeReason: closure.reason,
    settleTxid: closure.settleTxid,
    saleSats: closure.saleSats,
    settleBlockHeight: closure.settleBlock?.height ?? null,
    settleBlockTime: closure.settleBlock?.time ?? null,
  };
}
