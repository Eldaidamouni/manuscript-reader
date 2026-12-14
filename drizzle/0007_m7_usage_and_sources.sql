ALTER TABLE `ai_messages` ADD `cost_micros` integer;--> statement-breakpoint
ALTER TABLE `ai_operations` ADD `cost_micros` integer;--> statement-breakpoint
ALTER TABLE `ai_operations` ADD `paper_id` text REFERENCES papers(id) ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE `ai_settings` ADD `monthly_cost_cap_micros` integer;--> statement-breakpoint
ALTER TABLE `papers` ADD `source_format` text;--> statement-breakpoint
ALTER TABLE `papers` ADD `source_sha256` text;