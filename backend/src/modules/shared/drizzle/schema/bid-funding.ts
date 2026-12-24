import { index, int, mysqlTable, primaryKey, varchar } from 'drizzle-orm/mysql-core';

/**
 * The buyer's coins of every open bid, one row per coin (PSBT inputs 1..N).
 *
 * The primary key makes a coin back at most one open bid per cat coin: a newer
 * bid that spends the same coin replaces the older one, whatever buyer address
 * it names, because only one of the two could ever settle. The same coin may
 * back bids on other cats.
 *
 * `bid_id` names the row in `bids`. There is no foreign key: a row whose bid
 * is gone claims nothing, and the next bid with that coin takes it over.
 */
export const bidFunding = mysqlTable(
  'bid_funding',
  {
    network: varchar('network', { length: 16 }).notNull(),
    catTxid: varchar('cat_txid', { length: 64 }).notNull(),
    catVout: int('cat_vout').notNull(),
    fundingTxid: varchar('funding_txid', { length: 64 }).notNull(),
    fundingVout: int('funding_vout').notNull(),
    bidId: varchar('bid_id', { length: 36 }).notNull(),
  },
  (table) => [
    primaryKey({
      name: 'bid_funding_coin',
      columns: [table.network, table.catTxid, table.catVout, table.fundingTxid, table.fundingVout],
    }),
    index('idx_bid_funding_bid').on(table.bidId),
  ],
);
