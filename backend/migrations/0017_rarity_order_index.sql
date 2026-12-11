ALTER TABLE `cats` ADD `rarity_unranked` boolean GENERATED ALWAYS AS (`rarity_rank` IS NULL) STORED;--> statement-breakpoint
CREATE INDEX `idx_cats_rarity_order` ON `cats` (`rarity_unranked`,`rarity_rank`,`cat_number`);--> statement-breakpoint
CREATE INDEX `idx_cats_category_rarity_order` ON `cats` (`category`,`rarity_unranked`,`rarity_rank`,`cat_number`);