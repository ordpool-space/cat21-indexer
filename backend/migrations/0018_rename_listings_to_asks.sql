RENAME TABLE `listings` TO `asks`;--> statement-breakpoint
RENAME TABLE `listings_archive` TO `asks_archive`;--> statement-breakpoint
ALTER TABLE `asks_archive` RENAME COLUMN `listing_id` TO `ask_id`;--> statement-breakpoint
ALTER TABLE `asks` DROP INDEX `listings_utxo_unique`;--> statement-breakpoint
DROP INDEX `idx_listings_outpoint` ON `asks`;--> statement-breakpoint
DROP INDEX `idx_listings_signed_at` ON `asks`;--> statement-breakpoint
DROP INDEX `idx_listings_headline_cat_number` ON `asks`;--> statement-breakpoint
DROP INDEX `idx_listings_archive_reason_block_time` ON `asks_archive`;--> statement-breakpoint
DROP INDEX `idx_listings_archive_headline_closed` ON `asks_archive`;--> statement-breakpoint
DROP INDEX `idx_listings_archive_opened_closed` ON `asks_archive`;--> statement-breakpoint
DROP INDEX `idx_listings_archive_block_height` ON `asks_archive`;--> statement-breakpoint
ALTER TABLE `asks` DROP PRIMARY KEY;--> statement-breakpoint
ALTER TABLE `asks_archive` DROP PRIMARY KEY;--> statement-breakpoint
ALTER TABLE `asks` ADD PRIMARY KEY(`id`);--> statement-breakpoint
ALTER TABLE `asks_archive` ADD PRIMARY KEY(`id`);--> statement-breakpoint
ALTER TABLE `asks` ADD CONSTRAINT `asks_utxo_unique` UNIQUE(`network`,`cat_txid`,`cat_vout`);--> statement-breakpoint
CREATE INDEX `idx_asks_outpoint` ON `asks` (`cat_txid`,`cat_vout`);--> statement-breakpoint
CREATE INDEX `idx_asks_signed_at` ON `asks` (`signed_at`);--> statement-breakpoint
CREATE INDEX `idx_asks_headline_cat_number` ON `asks` (`headline_cat_number`);--> statement-breakpoint
CREATE INDEX `idx_asks_archive_reason_block_time` ON `asks_archive` (`close_reason`,`settle_block_time`);--> statement-breakpoint
CREATE INDEX `idx_asks_archive_headline_closed` ON `asks_archive` (`headline_cat_number`,`closed_at`);--> statement-breakpoint
CREATE INDEX `idx_asks_archive_opened_closed` ON `asks_archive` (`opened_at`,`closed_at`);--> statement-breakpoint
CREATE INDEX `idx_asks_archive_block_height` ON `asks_archive` (`settle_block_height`);