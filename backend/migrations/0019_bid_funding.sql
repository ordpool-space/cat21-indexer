CREATE TABLE `bid_funding` (
	`network` varchar(16) NOT NULL,
	`cat_txid` varchar(64) NOT NULL,
	`cat_vout` int NOT NULL,
	`funding_txid` varchar(64) NOT NULL,
	`funding_vout` int NOT NULL,
	`bid_id` varchar(36) NOT NULL,
	CONSTRAINT `bid_funding_coin` PRIMARY KEY(`network`,`cat_txid`,`cat_vout`,`funding_txid`,`funding_vout`)
);
--> statement-breakpoint
CREATE INDEX `idx_bid_funding_bid` ON `bid_funding` (`bid_id`);