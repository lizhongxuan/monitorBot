-- Tool registry: the design's remaining boundaries (2026-12-16). Only ALTER/CREATE, no data change.

-- 6.1: a temporary sub-Bot ends by itself. At expires_at the worker disables it and revokes everything it held.
ALTER TABLE monitor_managed_bots ADD COLUMN expires_at timestamptz;
CREATE INDEX monitor_managed_bots_expiring ON monitor_managed_bots (expires_at) WHERE expires_at IS NOT NULL AND status IN ('CREATING','TRIAL','ACTIVE');

-- 10.4: when a rule last judged an event and a collector last collected; 14 days unused is stale, 30 days archived.
-- Existing rows start from now, so nothing is called unused on the day this ships.
ALTER TABLE rules ADD COLUMN last_used_at timestamptz NOT NULL DEFAULT clock_timestamp();
ALTER TABLE collectors ADD COLUMN last_used_at timestamptz NOT NULL DEFAULT clock_timestamp();

-- 4.5 / 9.3: a sub-Bot's tool call records the tokens its thread had used then (the executor's usage ledger),
-- so the task's token budget is checked before a call runs.
ALTER TABLE monitor_tool_calls ADD COLUMN thread_tokens integer CHECK (thread_tokens >= 0),
  ADD COLUMN token_budget integer CHECK (token_budget > 0);

-- 7.7: an exception a rule could not decide goes to a "守触发" sub-Bot. Exceptions of the same rule and object
-- within the merge window join one investigation (one task). Its verdict is written back to every event in it;
-- when it gives none, the server's own judgment (the model loop, or a person) takes over.
CREATE TABLE monitor_event_investigations (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  dedupe_key text NOT NULL CHECK (char_length(dedupe_key) BETWEEN 1 AND 300),
  rule_id uuid,
  object_ref text NOT NULL DEFAULT '' CHECK (char_length(object_ref) <= 500),
  task_id uuid,
  event_ids uuid[] NOT NULL DEFAULT '{}',
  source_event_ids uuid[] NOT NULL DEFAULT '{}',
  jobs jsonb NOT NULL DEFAULT '[]',
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'DECIDED', 'FALLBACK')),
  verdict text CHECK (verdict IN ('RISK', 'FALSE_ALARM')),
  reason text NOT NULL DEFAULT '' CHECK (char_length(reason) <= 2000),
  window_until timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (organization_id, project_id, user_id) REFERENCES project_memberships(organization_id, project_id, user_id)
);
CREATE INDEX monitor_event_investigations_open ON monitor_event_investigations (organization_id, project_id, user_id, dedupe_key, window_until)
  WHERE status = 'OPEN';

DO $$
BEGIN
  EXECUTE 'ALTER TABLE monitor_event_investigations ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE monitor_event_investigations FORCE ROW LEVEL SECURITY';
  EXECUTE 'CREATE POLICY monitor_event_investigations_owner ON monitor_event_investigations USING (' ||
    'organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND ' ||
    'project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid AND ' ||
    'user_id = current_setting(''app.user'', true))';
END $$;

-- Retest G1 P1-13: a field-remap switch commits with its own SWITCHING run record, finished by the next run if the worker stops.
ALTER TABLE monitor_field_remap_runs DROP CONSTRAINT monitor_field_remap_runs_status_check;
ALTER TABLE monitor_field_remap_runs ADD CONSTRAINT monitor_field_remap_runs_status_check
  CHECK (status IN ('FAILED', 'NEEDS_CONFIRM', 'SWITCH_FAILED', 'SWITCHED', 'ROLLED_BACK', 'SWITCHING'));
