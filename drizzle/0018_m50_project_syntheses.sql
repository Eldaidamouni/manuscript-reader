CREATE TABLE `project_syntheses` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`input_hash` text NOT NULL,
	`paper_ids` text NOT NULL,
	`content` text NOT NULL,
	`removed` text DEFAULT '[]' NOT NULL,
	`provider` text NOT NULL,
	`model` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_syntheses_project_unique` ON `project_syntheses` (`project_id`);
