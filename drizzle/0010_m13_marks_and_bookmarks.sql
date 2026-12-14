ALTER TABLE `highlights` ADD `style` text DEFAULT 'highlight' NOT NULL;--> statement-breakpoint
ALTER TABLE `papers` ADD `bookmarks` text DEFAULT '[]' NOT NULL;