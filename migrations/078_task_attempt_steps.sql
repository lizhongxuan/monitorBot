-- 2026-12-17 任务页按工作项重做：子 Bot 每一次执行的步骤都留下来。
-- monitor_tasks.native_run 只装着当前这一次的步骤；返工、继续、按回答接着做都会换一次新的，前一次的步骤就没了。
-- 这个触发器在 attempt 或 revision 变的那一刻，把上一次的步骤照原样存一行（同一个事务里，回滚就一起没）。
CREATE TABLE monitor_task_attempt_steps (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  task_id uuid NOT NULL,
  task_revision integer NOT NULL,
  attempt integer NOT NULL,
  -- Who ran it (NULL: the main Bot's own session, or not bound yet).
  managed_bot_id text,
  steps jsonb NOT NULL CHECK (jsonb_typeof(steps) = 'array'),
  ended_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (task_id, task_revision, attempt),
  FOREIGN KEY (organization_id, project_id, user_id, task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE
);

CREATE FUNCTION monitor_tasks_keep_steps() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF jsonb_typeof(OLD.native_run->'steps') = 'array' AND jsonb_array_length(OLD.native_run->'steps') > 0 THEN
    INSERT INTO monitor_task_attempt_steps (organization_id, project_id, user_id, task_id, task_revision, attempt, managed_bot_id, steps)
      VALUES (OLD.organization_id, OLD.project_id, OLD.user_id, OLD.id, OLD.revision, OLD.attempt, OLD.managed_bot_id, OLD.native_run->'steps')
      ON CONFLICT (task_id, task_revision, attempt) DO UPDATE SET steps = EXCLUDED.steps, ended_at = EXCLUDED.ended_at;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER monitor_tasks_keep_steps AFTER UPDATE ON monitor_tasks
  FOR EACH ROW WHEN (OLD.attempt IS DISTINCT FROM NEW.attempt OR OLD.revision IS DISTINCT FROM NEW.revision)
  EXECUTE FUNCTION monitor_tasks_keep_steps();

ALTER TABLE monitor_task_attempt_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_task_attempt_steps FORCE ROW LEVEL SECURITY;
CREATE POLICY monitor_task_attempt_steps_owner ON monitor_task_attempt_steps USING (
  organization_id = NULLIF(current_setting('app.org', true), '')::uuid AND
  project_id = NULLIF(current_setting('app.project', true), '')::uuid AND
  user_id = current_setting('app.user', true));
