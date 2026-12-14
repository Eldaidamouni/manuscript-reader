CREATE TABLE `draft_versions` (
	`id` text PRIMARY KEY NOT NULL,
	`node_id` text NOT NULL,
	`version` integer NOT NULL,
	`draft_md` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`node_id`) REFERENCES `outline_nodes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `draft_versions_unique` ON `draft_versions` (`node_id`,`version`);
--> statement-breakpoint
CREATE TABLE `outline_nodes` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`parent_id` text,
	`title` text NOT NULL,
	`position` integer NOT NULL,
	`draft_md` text DEFAULT '' NOT NULL,
	`edited` integer DEFAULT false NOT NULL,
	`version` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`parent_id`) REFERENCES `outline_nodes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `outline_project_order_idx` ON `outline_nodes` (`project_id`,`parent_id`,`position`);
--> statement-breakpoint
CREATE TABLE `outline_notes` (
	`id` text PRIMARY KEY NOT NULL,
	`node_id` text NOT NULL,
	`note_id` text NOT NULL,
	`position` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`node_id`) REFERENCES `outline_nodes`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`note_id`) REFERENCES `notes`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `outline_notes_unique` ON `outline_notes` (`node_id`,`note_id`);
--> statement-breakpoint
CREATE TABLE `paper_summaries` (
	`id` text PRIMARY KEY NOT NULL,
	`paper_id` text NOT NULL,
	`fields` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`paper_id`) REFERENCES `papers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `paper_summaries_paper_id_unique` ON `paper_summaries` (`paper_id`);
--> statement-breakpoint
CREATE TABLE `project_answers` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`question` text NOT NULL,
	`text` text NOT NULL,
	`issues` text NOT NULL,
	`provider` text NOT NULL,
	`model` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `project_answers_project_idx` ON `project_answers` (`project_id`,`created_at`);
--> statement-breakpoint
CREATE TABLE `project_papers` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`paper_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`paper_id`) REFERENCES `papers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_papers_unique` ON `project_papers` (`project_id`,`paper_id`);
--> statement-breakpoint
CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`target_journal` text,
	`csl_style` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
