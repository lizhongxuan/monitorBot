-- One optional, tool-less planning turn after acceptance has been frozen.
-- Its output contains only reviewed method references for this revision.
ALTER TABLE monitor_task_plans DROP CONSTRAINT monitor_task_plans_purpose_check;
ALTER TABLE monitor_task_plans ADD CONSTRAINT monitor_task_plans_purpose_check
  CHECK (purpose IN ('assign','improve','answer','plain','title','card','method'));
