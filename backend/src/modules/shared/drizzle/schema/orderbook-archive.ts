import { randomUUID } from 'node:crypto';
import { AnyMySqlColumn, datetime, index, mysqlTable, varchar } from 'drizzle-orm/mysql-core';

import { bidColumns } from './bids';
import { askColumns } from './asks';
import { closureColumns } from './orderbook-closure';

/**
 * The indexes both archives carry, so the chart and history queries read a
 * range instead of the whole table:
 * - `(close_reason, settle_block_time)`: sales over time ("every `sold` row
 *   between two block times"), the price and volume chart.
 * - `(headline_cat_number, closed_at)`: the history of one cat.
 * - `(opened_at, closed_at)`: which rows were open at a past moment, the
 *   orderbook depth and spread chart.
 * - `(settle_block_height)`: settle txs still waiting for a confirmation.
 */
function archiveIndexes(
  table: string,
  t: {
    closeReason: AnyMySqlColumn;
    settleBlockTime: AnyMySqlColumn;
    headlineCatNumber: AnyMySqlColumn;
    closedAt: AnyMySqlColumn;
    openedAt: AnyMySqlColumn;
    settleBlockHeight: AnyMySqlColumn;
  },
) {
  return [
    index(`idx_${table}_reason_block_time`).on(t.closeReason, t.settleBlockTime),
    index(`idx_${table}_headline_closed`).on(t.headlineCatNumber, t.closedAt),
    index(`idx_${table}_opened_closed`).on(t.openedAt, t.closedAt),
    index(`idx_${table}_block_height`).on(t.settleBlockHeight),
  ];
}

/**
 * Every ask that left the open book, with how it ended. A row is a copy of
 * the `asks` row at the moment it closed plus the closure columns.
 *
 * `ask_id` is the open row's id. It is not unique here: a asking again on
 * the same UTXO keeps the open row's id, so each superseded price becomes its
 * own archive row under the same `ask_id`. The side of the market is the
 * table itself: `asks_archive` holds asks, `bids_archive` holds bids.
 */
export const asksArchive = mysqlTable(
  'asks_archive',
  {
    id: varchar('id', { length: 36 }).primaryKey().$defaultFn(() => randomUUID()),
    askId: varchar('ask_id', { length: 36 }).notNull(),
    ...askColumns(),
    createdAt: datetime('created_at', { mode: 'date', fsp: 3 }).notNull(),
    ...closureColumns(),
  },
  (table) => archiveIndexes('asks_archive', table),
);

/**
 * Every bid that left the open book, with how it ended. A row is a copy of the
 * `bids` row at the moment it closed plus the closure columns. The PSBT stays,
 * so a `sold` row can be re-checked against its settlement tx offline.
 */
export const bidsArchive = mysqlTable(
  'bids_archive',
  {
    id: varchar('id', { length: 36 }).primaryKey().$defaultFn(() => randomUUID()),
    bidId: varchar('bid_id', { length: 36 }).notNull(),
    ...bidColumns(),
    createdAt: datetime('created_at', { mode: 'date', fsp: 3 }).notNull(),
    ...closureColumns(),
  },
  (table) => archiveIndexes('bids_archive', table),
);
