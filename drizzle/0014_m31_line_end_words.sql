DROP TRIGGER library_fts_pages_insert;
--> statement-breakpoint
DROP TRIGGER library_fts_pages_update;
--> statement-breakpoint
CREATE TRIGGER library_fts_pages_insert AFTER INSERT ON pages
WHEN EXISTS (SELECT 1 FROM papers WHERE id = NEW.paper_id AND has_text_layer = 1)
BEGIN
  INSERT INTO library_fts VALUES ('page', NEW.id, NEW.paper_id, NEW.text || CASE WHEN instr(NEW.text, '-' || char(10)) > 0 THEN char(10) || replace(NEW.text, '-' || char(10), '') ELSE '' END);
END;
--> statement-breakpoint
CREATE TRIGGER library_fts_pages_update AFTER UPDATE OF paper_id, text ON pages
BEGIN
  DELETE FROM library_fts WHERE source_kind = 'page' AND source_id = OLD.id;
  INSERT INTO library_fts SELECT 'page', NEW.id, NEW.paper_id, NEW.text || CASE WHEN instr(NEW.text, '-' || char(10)) > 0 THEN char(10) || replace(NEW.text, '-' || char(10), '') ELSE '' END
  WHERE EXISTS (SELECT 1 FROM papers WHERE id = NEW.paper_id AND has_text_layer = 1);
END;
--> statement-breakpoint
DELETE FROM library_fts WHERE source_kind = 'page';
--> statement-breakpoint
INSERT INTO library_fts SELECT 'page', pages.id, pages.paper_id, pages.text || CASE WHEN instr(pages.text, '-' || char(10)) > 0 THEN char(10) || replace(pages.text, '-' || char(10), '') ELSE '' END
FROM pages JOIN papers ON papers.id = pages.paper_id WHERE papers.has_text_layer = 1;
