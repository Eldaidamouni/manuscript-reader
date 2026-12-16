ALTER TABLE `projects` ADD `manuscript_md` text;--> statement-breakpoint
ALTER TABLE `projects` ADD `manuscript_version` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `own_text_ai` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `own_text_ai_at` integer;--> statement-breakpoint
ALTER TABLE `projects` ADD `own_text_ai_provider` text;--> statement-breakpoint
CREATE TABLE `manuscript_versions` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`version` integer NOT NULL,
	`markdown` text NOT NULL,
	`reason` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `manuscript_versions_project_idx` ON `manuscript_versions` (`project_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `manuscript_checks_dismissed` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`check_hash` text NOT NULL,
	`kind` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `manuscript_checks_dismissed_unique` ON `manuscript_checks_dismissed` (`project_id`,`check_hash`);
