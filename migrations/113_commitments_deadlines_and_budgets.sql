-- OPT-03, OPT-05, OPT-08: verifiable task commitments (next step, dependencies,
-- latest action time, deadline plan) and persistent separate retry/rework/format/veto budgets.

CREATE TABLE monitor_task_commitments (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL,
  task_revision integer NOT NULL DEFAULT 1 CHECK (task_revision > 0),
  step_key text NOT NULL CHECK (char_length(step_key) BETWEEN 1 AND 120),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 240),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN (
    'queued', 'running', 'waiting_evidence', 'waiting_owner', 'paused', 'done', 'stopped', 'failed'
  )),
  executor text CHECK (executor IS NULL OR char_length(executor) <= 160),
  depends_on jsonb NOT NULL DEFAULT '[]'::jsonb,
  waiting_for text CHECK (waiting_for IS NULL OR char_length(waiting_for) <= 240),
  source_verified boolean NOT NULL DEFAULT false,
  permission_verified boolean NOT NULL DEFAULT false,
  schedule_verified boolean NOT NULL DEFAULT false,
  last_progress_at timestamptz,
  next_check_at timestamptz,
  latest_action_at timestamptz,
  stop_at timestamptz,
  budget_left integer NOT NULL DEFAULT 2 CHECK (budget_left >= 0),
  stop_reason text CHECK (stop_reason IS NULL OR char_length(stop_reason) <= 240),
  deadline_plan jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id, id),
  UNIQUE (organization_id, project_id, user_id, task_id, task_revision, step_key),
  FOREIGN KEY (organization_id, project_id, user_id, task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE
);

CREATE INDEX monitor_task_commitments_due
  ON monitor_task_commitments (organization_id, project_id, user_id, next_check_at)
  WHERE status IN ('queued', 'running', 'waiting_evidence');

ALTER TABLE monitor_tasks
  ADD COLUMN IF NOT EXISTS read_retry_count integer NOT NULL DEFAULT 0 CHECK (read_retry_count >= 0),
  ADD COLUMN IF NOT EXISTS rework_retry_count integer NOT NULL DEFAULT 0 CHECK (rework_retry_count >= 0),
  ADD COLUMN IF NOT EXISTS format_retry_count integer NOT NULL DEFAULT 0 CHECK (format_retry_count >= 0),
  ADD COLUMN IF NOT EXISTS review_veto_count integer NOT NULL DEFAULT 0 CHECK (review_veto_count >= 0),
  ADD COLUMN IF NOT EXISTS last_failure_digest text CHECK (last_failure_digest IS NULL OR char_length(last_failure_digest) <= 128),
  ADD COLUMN IF NOT EXISTS total_deadline_at timestamptz;

ALTER TABLE monitor_task_commitments ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_task_commitments FORCE ROW LEVEL SECURITY;
CREATE POLICY owner ON monitor_task_commitments USING (
  organization_id = NULLIF(current_setting('app.org', true), '')::uuid AND
  project_id = NULLIF(current_setting('app.project', true), '')::uuid AND
  user_id = current_setting('app.user', true));
