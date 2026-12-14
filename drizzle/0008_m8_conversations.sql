ALTER TABLE `ai_messages` ADD `conversation_id` text;--> statement-breakpoint
-- Questions asked before conversations existed become one conversation for each paper.
UPDATE `ai_messages` SET `conversation_id` = `thread_id`;
