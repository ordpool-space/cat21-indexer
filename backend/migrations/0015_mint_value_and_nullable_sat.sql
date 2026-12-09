-- `value` holds the value of the mint tx's first output. Rows are reset to
-- NULL and refilled from electrs by the boot-time backfill
-- (SyncService.backfillMintValue). `sat` is nullable for a cat without a
-- sat (unbound).
ALTER TABLE `cats` MODIFY `value` bigint NULL;--> statement-breakpoint
ALTER TABLE `cats` MODIFY `sat` bigint NULL;--> statement-breakpoint
UPDATE `cats` SET `value` = NULL;
