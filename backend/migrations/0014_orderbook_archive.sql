-- The orderbook archive. Every path that removes a row from `listings` or
-- `bids` (pruner, cancel, re-post, settlement) copies it here first, with
-- how it ended, so the orderbook keeps its full history: sales, prices,
-- withdrawn and replaced offers. Pure additions; the open tables are
-- untouched.
--
-- close_reason: sold | spent | cats-drift | funding-spent | invalid-psbt |
--   cancelled | superseded | unknown (see schema/orderbook-closure.ts).
-- settle_txid: the tx that spent the cat UTXO, when one is known.
-- sale_sats: what the seller was paid, set only for `sold`.
-- settle_block_height / settle_block_time: the block that confirmed
--   settle_txid (block time in unix seconds, from the block itself); null
--   while unconfirmed.
-- opened_at / closed_at: when this version of the row entered and left the
--   open book, for depth and spread over time.
CREATE TABLE `listings_archive` (
	`id` varchar(36) NOT NULL,
	`listing_id` varchar(36) NOT NULL,
	`network` varchar(16) NOT NULL,
	`cat_number` int NOT NULL,
	`cats_on_utxo` json NOT NULL,
	`headline_cat_number` int NOT NULL,
	`ask_sats` bigint NOT NULL,
	`pay_to` varchar(128) NOT NULL,
	`cat_txid` varchar(64) NOT NULL,
	`cat_vout` int NOT NULL,
	`ordinals_address` varchar(128) NOT NULL,
	`signed_at` bigint NOT NULL,
	`signature` varchar(512) NOT NULL,
	`created_at` datetime(3) NOT NULL,
	`close_reason` varchar(16) NOT NULL,
	`settle_txid` varchar(64),
	`sale_sats` bigint,
	`settle_block_height` int,
	`settle_block_time` bigint,
	`opened_at` datetime(3) NOT NULL,
	`closed_at` datetime(3) NOT NULL,
	CONSTRAINT `listings_archive_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `idx_listings_archive_reason_block_time` ON `listings_archive` (`close_reason`, `settle_block_time`);
--> statement-breakpoint
CREATE INDEX `idx_listings_archive_headline_closed` ON `listings_archive` (`headline_cat_number`, `closed_at`);
--> statement-breakpoint
CREATE INDEX `idx_listings_archive_opened_closed` ON `listings_archive` (`opened_at`, `closed_at`);
--> statement-breakpoint
CREATE INDEX `idx_listings_archive_block_height` ON `listings_archive` (`settle_block_height`);
--> statement-breakpoint
CREATE TABLE `bids_archive` (
	`id` varchar(36) NOT NULL,
	`bid_id` varchar(36) NOT NULL,
	`network` varchar(16) NOT NULL,
	`cat_txid` varchar(64) NOT NULL,
	`cat_vout` int NOT NULL,
	`cats_on_utxo` json NOT NULL,
	`headline_cat_number` int NOT NULL,
	`bid_sats` bigint NOT NULL,
	`buyer_ordinals_address` varchar(128) NOT NULL,
	`buyer_payment_address` varchar(128) NOT NULL,
	`seller_payment_address` varchar(128) NOT NULL,
	`psbt_base64` text NOT NULL,
	`created_at` datetime(3) NOT NULL,
	`close_reason` varchar(16) NOT NULL,
	`settle_txid` varchar(64),
	`sale_sats` bigint,
	`settle_block_height` int,
	`settle_block_time` bigint,
	`opened_at` datetime(3) NOT NULL,
	`closed_at` datetime(3) NOT NULL,
	CONSTRAINT `bids_archive_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `idx_bids_archive_reason_block_time` ON `bids_archive` (`close_reason`, `settle_block_time`);
--> statement-breakpoint
CREATE INDEX `idx_bids_archive_headline_closed` ON `bids_archive` (`headline_cat_number`, `closed_at`);
--> statement-breakpoint
CREATE INDEX `idx_bids_archive_opened_closed` ON `bids_archive` (`opened_at`, `closed_at`);
--> statement-breakpoint
CREATE INDEX `idx_bids_archive_block_height` ON `bids_archive` (`settle_block_height`);
