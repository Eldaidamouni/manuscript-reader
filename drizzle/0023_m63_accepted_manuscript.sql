-- 0.2.3: a PDF that is the author's accepted manuscript, whose page numbers differ from the journal's.
ALTER TABLE `papers` ADD `accepted_manuscript` integer DEFAULT false NOT NULL;
