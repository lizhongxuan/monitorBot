-- PA-12 (line B2): every model call made for monitoring is recorded with why the
-- approved rules could not decide, how large it was and which limits applied.
-- OpenMausBot does not report tokens, so usage is the prompt and reply size in characters.
CREATE TABLE monitor_model_calls (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('source.event.judgment', 'request.config_draft')),
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  operation_id uuid,
  source_event_id uuid,
  prompt_chars integer NOT NULL CHECK (prompt_chars >= 0),
  reply_chars integer CHECK (reply_chars >= 0),
  outcome text NOT NULL CHECK (outcome IN ('COMPLETED', 'WORKING', 'NEEDS_APPROVAL', 'RATE_LIMITED', 'FAILED', 'UNKNOWN')),
  limits jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(limits) = 'object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);
CREATE INDEX monitor_model_calls_recent ON monitor_model_calls (organization_id, project_id, created_at DESC);

ALTER TABLE monitor_model_calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_model_calls FORCE ROW LEVEL SECURITY;
CREATE POLICY app_tenant_scope ON monitor_model_calls
  USING (organization_id = NULLIF(current_setting('app.org', true), '')::uuid
     AND project_id = NULLIF(current_setting('app.project', true), '')::uuid)
  WITH CHECK (organization_id = NULLIF(current_setting('app.org', true), '')::uuid
     AND project_id = NULLIF(current_setting('app.project', true), '')::uuid);
