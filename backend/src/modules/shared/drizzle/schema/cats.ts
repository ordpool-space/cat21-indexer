import { randomUUID } from 'node:crypto';
import {
  mysqlTable,
  varchar,
  int,
  bigint,
  double,
  boolean,
  text,
  datetime,
  index,
} from 'drizzle-orm/mysql-core';
import { sql } from 'drizzle-orm';
import { jsonColumn } from './json-column';

const jsonStringArray = jsonColumn<string[]>();

export const cats = mysqlTable(
  'cats',
  {
    id: varchar('id', { length: 36 }).primaryKey().$defaultFn(() => randomUUID()),

    // Core identification
    catNumber: int('cat_number').notNull().unique(),
    txHash: varchar('tx_hash', { length: 64 }).notNull().unique(),
    blockHash: varchar('block_hash', { length: 64 }).notNull(),
    blockHeight: int('block_height').notNull(),
    mintedAt: datetime('minted_at', { mode: 'date', fsp: 3 }).notNull(),
    // Address of the mint tx's first output, as ord's `minted_by`. Null when that
    // output's script has no address: OP_RETURN, but also spendable P2PK or bare
    // multisig, so null does not mean the cat is free.
    mintedBy: varchar('minted_by', { length: 256 }),

    // Transaction data (from ord)
    fee: bigint('fee', { mode: 'number' }).notNull(),
    weight: int('weight').notNull(),
    size: int('size').notNull(),
    feeRate: double('feerate').notNull(),
    // ord's `sat`; null when the cat has no sat (an unbound cat, minted from a
    // zero-value input 0, cat21-ord inscription_updater.rs `unbound`).
    sat: bigint('sat', { mode: 'number' }),
    // Value of the mint tx's first output in sats, read from electrs at sync.
    // Fixed for life, unlike ord's `value`, which follows the cat's current
    // output. Null until the boot-time backfill has read it.
    value: bigint('value', { mode: 'number' }),

    // Category (derived from catNumber)
    category: varchar('category', { length: 50 }).notNull().default(''),

    // Traits (computed from ordpool-parser — always present)
    genesis: boolean('genesis').notNull().default(false),
    catColors: jsonStringArray('cat_colors').notNull().default([]),
    // Single field mirrors what the parser emits ('Male' | 'Female').
    // Empty string for the rare row that has neither (e.g. the genesis
    // cat in some fixtures); never null so the column can stay NOT NULL.
    gender: varchar('gender', { length: 10 }).notNull().default(''),
    designIndex: int('design_index').notNull().default(0),
    designPose: varchar('design_pose', { length: 50 }).notNull().default(''),
    designExpression: varchar('design_expression', { length: 50 }).notNull().default(''),
    designPattern: varchar('design_pattern', { length: 50 }).notNull().default(''),
    designFacing: varchar('design_facing', { length: 10 }).notNull().default(''),
    laserEyes: varchar('laser_eyes', { length: 50 }).notNull().default('None'),
    background: varchar('background', { length: 50 }).notNull().default(''),
    backgroundColors: jsonStringArray('background_colors').notNull().default([]),
    crown: varchar('crown', { length: 50 }).notNull().default('None'),
    glasses: varchar('glasses', { length: 50 }).notNull().default('None'),
    glassesColors: jsonStringArray('glasses_colors').notNull().default([]),

    // Dominant body-color bucket for trait search: one of `red`, `orange`,
    // `yellow`, `green`, `blue`, `purple`, `pink`, or NULL for genesis cats
    // (which have no body hue). Computed from feeRate + cat-hash bytes[1]
    // via ordpool-parser's getCatColorCategory. Nullable so the migration
    // can land before the boot-time backfill completes.
    dominantColorCategory: varchar('dominant_color_category', { length: 20 }),

    // Per-category OpenRarity score. `rarityBits` is the raw Σ -log₂(p_i)
    // sum (the "23.4 bits" headline); `rarityRank` is the 1-based rank
    // INSIDE the cat's category (sub1k cats compete against sub1k cats
    // only). Both nullable while the boot-time backfill is in flight.
    // Computed via ordpool-parser's scoreAndRank.
    rarityBits: double('rarity_bits'),
    rarityRank: int('rarity_rank'),
    // `rarity_rank IS NULL`, stored, so the rarity sort (unranked cats last,
    // then rank, then cat number) is three plain columns an index can
    // serve. An `IS NULL` expression in ORDER BY forces MariaDB to sort
    // every matching row on each request.
    rarityUnranked: boolean('rarity_unranked').generatedAlwaysAs(sql`\`rarity_rank\` IS NULL`, { mode: 'stored' }),
  },
  (t) => [
    index('idx_cats_block_height').on(t.blockHeight),
    index('idx_cats_minted_by').on(t.mintedBy),
    index('idx_cats_genesis').on(t.genesis),
    index('idx_cats_design_pose').on(t.designPose),
    index('idx_cats_laser_eyes').on(t.laserEyes),
    index('idx_cats_background').on(t.background),
    index('idx_cats_crown').on(t.crown),
    index('idx_cats_glasses').on(t.glasses),
    index('idx_cats_feerate').on(t.feeRate),
    index('idx_cats_dominant_color_category').on(t.dominantColorCategory),
    index('idx_cats_category').on(t.category),
    // Composite index for "list cats in category by rank" — the primary
    // query path for the rarity-sorted gallery.
    index('idx_cats_category_rarity_rank').on(t.category, t.rarityRank),
    // The rarity sort in index order: /api/cats/numbers?sort=rarity walks the
    // first, a category gallery sorted by rarity (/api/cats/search with one
    // category and sort=rarity) walks the second. No filesort for either.
    index('idx_cats_rarity_order').on(t.rarityUnranked, t.rarityRank, t.catNumber),
    index('idx_cats_category_rarity_order').on(t.category, t.rarityUnranked, t.rarityRank, t.catNumber),
  ],
);
