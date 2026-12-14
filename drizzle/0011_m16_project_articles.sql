ALTER TABLE `search_results` ADD `reason` text;--> statement-breakpoint
ALTER TABLE `searches` ADD `project_id` text REFERENCES projects(id) ON DELETE cascade;--> statement-breakpoint
ALTER TABLE `searches` ADD `matched` integer;--> statement-breakpoint
CREATE INDEX `searches_project_idx` ON `searches` (`project_id`);