CREATE TABLE `highlights` (
	`id` text PRIMARY KEY NOT NULL,
	`paper_id` text NOT NULL,
	`page_number` integer NOT NULL,
	`kind` text NOT NULL,
	`color` text NOT NULL,
	`rects` text NOT NULL,
	`quote` text,
	`prefix` text,
	`suffix` text,
	`image_data_url` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`paper_id`) REFERENCES `papers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `highlights_paper_idx` ON `highlights` (`paper_id`,`page_number`);
--> statement-breakpoint
CREATE TABLE `notes` (
	`id` text PRIMARY KEY NOT NULL,
	`paper_id` text,
	`highlight_id` text,
	`page_number` integer,
	`body_md` text NOT NULL,
	`note_type` text NOT NULL,
	`section_hint` text,
	`ai_written` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`paper_id`) REFERENCES `papers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`highlight_id`) REFERENCES `highlights`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `notes_paper_idx` ON `notes` (`paper_id`,`page_number`);
--> statement-breakpoint
CREATE INDEX `notes_highlight_idx` ON `notes` (`highlight_id`);
--> statement-breakpoint
CREATE TABLE `pages` (
	`id` text PRIMARY KEY NOT NULL,
	`paper_id` text NOT NULL,
	`page_number` integer NOT NULL,
	`text` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`paper_id`) REFERENCES `papers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `pages_paper_number_unique` ON `pages` (`paper_id`,`page_number`);
--> statement-breakpoint
CREATE TABLE `paper_tags` (
	`id` text PRIMARY KEY NOT NULL,
	`paper_id` text NOT NULL,
	`tag_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`paper_id`) REFERENCES `papers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`tag_id`) REFERENCES `tags`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `paper_tags_unique` ON `paper_tags` (`paper_id`,`tag_id`);
--> statement-breakpoint
CREATE TABLE `papers` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`authors` text NOT NULL,
	`journal` text,
	`year` integer,
	`doi` text,
	`pmid` text,
	`pmcid` text,
	`abstract` text,
	`citekey` text,
	`read_status` text NOT NULL,
	`ai_policy` text NOT NULL,
	`file_sha256` text,
	`has_text_layer` integer NOT NULL,
	`page_count` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `papers_citekey_unique` ON `papers` (`citekey`);
--> statement-breakpoint
CREATE UNIQUE INDEX `papers_file_sha256_unique` ON `papers` (`file_sha256`);
--> statement-breakpoint
CREATE TABLE `tags` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`normalized` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tags_normalized_unique` ON `tags` (`normalized`);
--> statement-breakpoint
CREATE VIRTUAL TABLE library_fts USING fts5(
  source_kind UNINDEXED,
  source_id UNINDEXED,
  paper_id UNINDEXED,
  content,
  tokenize = 'unicode61 remove_diacritics 2'
);
--> statement-breakpoint
CREATE TRIGGER library_fts_papers_insert AFTER INSERT ON papers
WHEN NEW.deleted_at IS NULL
BEGIN
  INSERT INTO library_fts VALUES ('paper', NEW.id, NEW.id, NEW.title);
END;
--> statement-breakpoint
CREATE TRIGGER library_fts_papers_update AFTER UPDATE OF title, deleted_at ON papers
BEGIN
  DELETE FROM library_fts WHERE source_kind = 'paper' AND source_id = OLD.id;
  INSERT INTO library_fts SELECT 'paper', NEW.id, NEW.id, NEW.title WHERE NEW.deleted_at IS NULL;
END;
--> statement-breakpoint
CREATE TRIGGER library_fts_papers_delete AFTER DELETE ON papers
BEGIN
  DELETE FROM library_fts WHERE paper_id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER library_fts_pages_insert AFTER INSERT ON pages
WHEN EXISTS (SELECT 1 FROM papers WHERE id = NEW.paper_id AND has_text_layer = 1)
BEGIN
  INSERT INTO library_fts VALUES ('page', NEW.id, NEW.paper_id, NEW.text);
END;
--> statement-breakpoint
CREATE TRIGGER library_fts_pages_update AFTER UPDATE OF paper_id, text ON pages
BEGIN
  DELETE FROM library_fts WHERE source_kind = 'page' AND source_id = OLD.id;
  INSERT INTO library_fts SELECT 'page', NEW.id, NEW.paper_id, NEW.text
  WHERE EXISTS (SELECT 1 FROM papers WHERE id = NEW.paper_id AND has_text_layer = 1);
END;
--> statement-breakpoint
CREATE TRIGGER library_fts_pages_delete AFTER DELETE ON pages
BEGIN
  DELETE FROM library_fts WHERE source_kind = 'page' AND source_id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER library_fts_notes_insert AFTER INSERT ON notes
WHEN NEW.deleted_at IS NULL
BEGIN
  INSERT INTO library_fts VALUES ('note', NEW.id, NEW.paper_id, NEW.body_md);
END;
--> statement-breakpoint
CREATE TRIGGER library_fts_notes_update AFTER UPDATE OF paper_id, body_md, deleted_at ON notes
BEGIN
  DELETE FROM library_fts WHERE source_kind = 'note' AND source_id = OLD.id;
  INSERT INTO library_fts SELECT 'note', NEW.id, NEW.paper_id, NEW.body_md
  WHERE NEW.deleted_at IS NULL;
END;
--> statement-breakpoint
CREATE TRIGGER library_fts_notes_delete AFTER DELETE ON notes
BEGIN
  DELETE FROM library_fts WHERE source_kind = 'note' AND source_id = OLD.id;
END;
