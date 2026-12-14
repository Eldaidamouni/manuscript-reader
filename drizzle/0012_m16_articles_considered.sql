ALTER TABLE `searches` ADD `considered` integer;--> statement-breakpoint
UPDATE `searches` SET `considered` = min(`matched`, 100) WHERE `source` = 'project';
