-- R9: a sub-Bot's question goes to the main Bot first. Its answer exchange is a
-- planning exchange of its own purpose; round is the attempt that asked.
ALTER TABLE monitor_task_plans DROP CONSTRAINT monitor_task_plans_purpose_check;
ALTER TABLE monitor_task_plans ADD CONSTRAINT monitor_task_plans_purpose_check CHECK (purpose IN ('assign','improve','answer'));
