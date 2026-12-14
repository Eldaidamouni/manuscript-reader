CREATE TABLE `zotero_items` (
	`id` text PRIMARY KEY NOT NULL,
	`item_key` text NOT NULL,
	`paper_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`paper_id`) REFERENCES `papers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `zotero_items_item_key_unique` ON `zotero_items` (`item_key`);