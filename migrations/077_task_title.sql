-- 2026-12-17: moni names a task from its content when the plan did not (the model was down, or the task was
-- titled with a bare reply such as「可以」before R9). That exchange is a planning exchange of its own purpose; round is the try.
ALTER TABLE monitor_task_plans DROP CONSTRAINT monitor_task_plans_purpose_check;
ALTER TABLE monitor_task_plans ADD CONSTRAINT monitor_task_plans_purpose_check CHECK (purpose IN ('assign','improve','answer','plain','title'));
