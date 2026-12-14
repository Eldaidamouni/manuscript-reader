CREATE TABLE `spike_highlights` (
	`id` text PRIMARY KEY NOT NULL,
	`page_number` integer NOT NULL,
	`quote` text NOT NULL,
	`rects` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "spike_highlight_positive_page_number" CHECK("spike_highlights"."page_number" > 0)
);
