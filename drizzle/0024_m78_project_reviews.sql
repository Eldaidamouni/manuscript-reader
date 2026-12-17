-- 0.2.15: a project's literature review (M78). Before the first review the row holds only the question.
-- project_syntheses (M50) stays, unused, so going back to 0.2.14 still works.
CREATE TABLE `project_reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`question` text DEFAULT '' NOT NULL,
	`input_hash` text,
	`paper_ids` text DEFAULT '[]' NOT NULL,
	`content` text,
	`provider` text,
	`model` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `project_reviews_project_unique` ON `project_reviews` (`project_id`);
