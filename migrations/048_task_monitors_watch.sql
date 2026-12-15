-- R5 line U (P0-1): a task the owner asked to keep watching ("监控本机测试结果")
-- is a monitor. Its first run is an ordinary task (the main Bot plans, a sub-Bot
-- sets it up, the server checks it). After it passes, the worker re-runs the
-- frozen command checks every watch_every_minutes with no model call and
-- reminds the owner when the result changes. watch_state holds the last result.
ALTER TABLE monitor_tasks
  ADD COLUMN kind text NOT NULL DEFAULT 'task' CHECK (kind IN ('task', 'monitor')),
  ADD COLUMN watch_every_minutes integer CHECK (watch_every_minutes BETWEEN 1 AND 1440),
  ADD COLUMN watch_state jsonb,
  ADD CONSTRAINT monitor_tasks_watch_kind CHECK (kind = 'monitor' OR (watch_every_minutes IS NULL AND watch_state IS NULL));

-- UI P1-1: planning gets three more tries in a fresh thread (seq 4-6) before a task stops.
ALTER TABLE monitor_task_plans DROP CONSTRAINT monitor_task_plans_seq_check;
ALTER TABLE monitor_task_plans ADD CONSTRAINT monitor_task_plans_seq_check CHECK (seq BETWEEN 1 AND 6);
