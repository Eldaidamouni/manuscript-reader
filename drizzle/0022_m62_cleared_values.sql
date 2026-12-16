-- 0.2.2: a suggestion removed by Clear table is marked "cleared", so the next read fills its cell again.
-- Before 0.2.2 a clear left no mark. A clear removes every unchecked value of a paper at once, so a summary with removed
-- suggestions and no unchecked value left is marked; one that still has an unchecked value had a value removed by hand,
-- and is left byte for byte. A summary that is not a JSON object is left as it is, so Reader still starts.
UPDATE `paper_summaries` SET `fields` = (
  SELECT json_group_object(`field`.`key`, CASE
    WHEN json_extract(`field`.`value`, '$.status') = 'dismissed' AND json_extract(`field`.`value`, '$.removedFrom') IS NULL
      THEN json_set(`field`.`value`, '$.cleared', json('true'))
    ELSE json(`field`.`value`) END)
  FROM json_each(`paper_summaries`.`fields`) AS `field`
)
WHERE json_valid(`fields`) AND json_type(`fields`) = 'object'
  AND NOT EXISTS (
    SELECT 1 FROM json_each(`paper_summaries`.`fields`) AS `field`
    WHERE json_type(`field`.`value`) = 'object' AND json_extract(`field`.`value`, '$.status') = 'ai_suggested'
  )
  AND EXISTS (
    SELECT 1 FROM json_each(`paper_summaries`.`fields`) AS `field`
    WHERE json_type(`field`.`value`) = 'object' AND json_extract(`field`.`value`, '$.status') = 'dismissed'
      AND json_extract(`field`.`value`, '$.removedFrom') IS NULL
  );
