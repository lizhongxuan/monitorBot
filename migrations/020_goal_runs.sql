-- A goal is a private, single-submit Bot job. Its local stop and upstream
-- receipt are independent. Neither goal text nor answers go in operations.
CREATE TABLE monitor_goal_runs (
  id uuid PRIMARY KEY REFERENCES monitor_chat_turns(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  chat_id uuid NOT NULL,
  target text NOT NULL CHECK (length(target) BETWEEN 1 AND 2000),
  bot_binding text NOT NULL,
  bot_id text NOT NULL,
  config_version text NOT NULL,
  thread_id text,
  upstream_status text NOT NULL DEFAULT 'SUBMITTING'
    CHECK (upstream_status IN ('SUBMITTING','RUNNING','WAITING_APPROVAL','SUBMIT_UNKNOWN','DONE','FAILED')),
  answer text,
  revision integer NOT NULL DEFAULT 1,
  stopped_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (bot_binding,thread_id),
  FOREIGN KEY (organization_id,project_id,user_id,chat_id)
    REFERENCES monitor_chats(organization_id,project_id,user_id,id) ON DELETE CASCADE
);
CREATE INDEX monitor_goal_runs_recent ON monitor_goal_runs
  (organization_id,project_id,user_id,created_at DESC,id DESC);
ALTER TABLE monitor_goal_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_goal_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY goal_owner ON monitor_goal_runs USING (
  organization_id = NULLIF(current_setting('app.org',true),'')::uuid
  AND project_id = NULLIF(current_setting('app.project',true),'')::uuid
  AND user_id = current_setting('app.user',true)
);
