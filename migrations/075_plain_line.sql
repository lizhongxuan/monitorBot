-- Design round 11: on a "子 Bot 说做不下去" card, moni writes the one plain line from the sub-Bot's words.
-- That exchange with the main Bot is a planning exchange of its own purpose; round is the card's rework count.
ALTER TABLE monitor_task_plans DROP CONSTRAINT monitor_task_plans_purpose_check;
ALTER TABLE monitor_task_plans ADD CONSTRAINT monitor_task_plans_purpose_check CHECK (purpose IN ('assign','improve','answer','plain'));
