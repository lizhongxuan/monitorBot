-- Line E: a monitor request can be made for one of the submitter's own tasks.
-- When its strategy gets a rule, the rule is linked to that task
-- (monitor_task_monitors), so alerts name the task. Adds a nullable column
-- only; no existing row is changed.
ALTER TABLE monitor_requests ADD COLUMN task_id uuid;
ALTER TABLE monitor_requests ADD CONSTRAINT monitor_requests_task_fk
  FOREIGN KEY (organization_id, project_id, submitted_by, task_id)
  REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE SET NULL (task_id);
CREATE INDEX monitor_requests_task_idx ON monitor_requests (organization_id, project_id, task_id) WHERE task_id IS NOT NULL;
