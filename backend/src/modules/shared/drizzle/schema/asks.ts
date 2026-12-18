import { randomUUID } from 'node:crypto';
import {
  mysqlTable,
  varchar,
  int,
  bigint,
  datetime,
  index,
  uniqueIndex,
} from 'drizzle-orm/mysql-core';

import { jsonColumn } from './json-column';

const jsonNumberArray = jsonColumn<number[]>();

/**
 * The columns of an ask between its id and `created_at`, shared by
 * `asks` and `asks_archive` so an archived row keeps exactly the
 * shape it had in the open book.
 */
export function askColumns() {
  return {
    // ---- The ask, as the seller submitted it under a session token ----
    // No signature covers these columns; the server checks the UTXO's
    // holder (electrs) and its cats (ord) at insert.

    // Bitcoin network of the ask — 'mainnet' /
    // 'testnet3' / 'testnet4' / 'signet' / 'regtest'. Load-bearing
    // for anti-replay across networks.
    network: varchar('network', { length: 16 }).notNull(),

    // Headline cat number for display. Always a member of
    // cats_on_utxo (SDK's serializeCats enforces this pre-sign).
    catNumber: int('cat_number').notNull(),

    // Snapshot of every cat currently on the UTXO the ask pins.
    // Sorted ascending, deduped — same byte order as the seller's
    // signed `cats=` line. Ord `/output/<outpoint>` is the source
    // of truth at insert time; the archiver re-checks hourly.
    catsOnUtxo: jsonNumberArray('cats_on_utxo').notNull(),

    // Denormalised headline for the (network, headline) sort index.
    // Same value as catNumber today; kept as its own indexed column
    // for the browse-by-headline query path.
    headlineCatNumber: int('headline_cat_number').notNull(),

    // askSats is bigint because Bitcoin prices routinely exceed 2^32
    // sats (2^32 = ~42 BTC — normal for a rare-cat ask). Capped
    // at 21 M BTC in application code (MAX_ASK_SATS in the SDK).
    askSats: bigint('ask_sats', { mode: 'number' }).notNull(),

    payTo: varchar('pay_to', { length: 128 }).notNull(),
    catTxid: varchar('cat_txid', { length: 64 }).notNull(),
    catVout: int('cat_vout').notNull(),
    ordinalsAddress: varchar('ordinals_address', { length: 128 }).notNull(),

    // Unix seconds when the server accepted the ask (server-assigned).
    // BIGINT (not INT) — INT overflows 2038-01-19 (Y2038). The archiver
    // moves a row by id guarded by this value.
    signedAt: bigint('signed_at', { mode: 'number' }).notNull(),

    // Always empty: an ask carries no signature of its own. The column
    // stays so a per-ask signature can be added without a schema change.
    signature: varchar('signature', { length: 512 }).notNull(),
  };
}

/**
 * The "cat orderbook" — public sell asks. Each row is a seller's
 * intent-to-sell for a specific cat UTXO at a specific price, submitted
 * under a Cat21 session token.
 *
 * v3 identity model (2026-07-22): the load-bearing identifier is
 * (cat_txid, cat_vout) — the UTXO — plus the FULL set of cats
 * riding on it (cats_on_utxo). A PSBT spends the whole UTXO, not
 * an individual sat; an ask that pretended to sell one cat while
 * hiding a bundle-mate would leak the bundle-mate to the buyer for
 * free.
 *
 * Anti-fraud gate: the session token (a BIP-322 signature over the
 * session message) proves control of `ordinals_address`, and at insert
 * the server checks that this address holds the UTXO (electrs) and that
 * ord lists exactly `cats_on_utxo` on it. No signature covers the row
 * itself, so a client trusts cat21-indexer for `ask_sats` and `pay_to`;
 * the buyer's PSBT is what settles, and the seller still signs it.
 *
 * Unique per UTXO: at most one active ask per
 * `(network, cat_txid, cat_vout)` — a seller asking again at a new
 * price overwrites their previous row via onDuplicateKeyUpdate.
 * The archiver moves a row to `asks_archive` by primary key `id`
 * guarded by `signed_at`, so a freshly upserted row stays open (see
 * the archiver).
 */
export const asks = mysqlTable(
  'asks',
  {
    id: varchar('id', { length: 36 }).primaryKey().$defaultFn(() => randomUUID()),
    ...askColumns(),
    // ---- Server-side ----
    createdAt: datetime('created_at', { mode: 'date', fsp: 3 })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    // v3 uniqueness: one active ask per UTXO per network. A seller
    // asking again under the same wallet at a new price replaces the
    // previous row atomically via onDuplicateKeyUpdate.
    uniqueIndex('asks_utxo_unique').on(table.network, table.catTxid, table.catVout),
    // Archiver scan: iterate asks and check outpoint against ord.
    // Kept even though (network, cat_txid, cat_vout) is already the
    // unique index — the archiver scans by outpoint alone and doesn't
    // filter by network in the query.
    index('idx_asks_outpoint').on(table.catTxid, table.catVout),
    // Feed sort: most recent first when browsing the orderbook.
    index('idx_asks_signed_at').on(table.signedAt),
    // Headline browse: "show me all asks sorted by lowest cat number".
    index('idx_asks_headline_cat_number').on(table.headlineCatNumber),
  ],
);
