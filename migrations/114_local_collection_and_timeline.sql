-- OPT-04, OPT-06, OPT-07, OPT-08: support 10-store / up-to-32-file local directory
-- collection & merge, roster reconciliation, deadline plan, persistent retry/rework
-- counters, in-place notice correction/supersession, and display state recovery.

ALTER TABLE monitor_local_cases
  DROP CONSTRAINT IF EXISTS monitor_local_cases_inputs_check,
  ADD CONSTRAINT monitor_local_cases_inputs_check CHECK (cardinality(inputs) BETWEEN 0 AND 32),
  ADD COLUMN IF NOT EXISTS roster jsonb,
  ADD COLUMN IF NOT EXISTS collection_state jsonb,
  ADD COLUMN IF NOT EXISTS deadline_plan jsonb,
  ADD COLUMN IF NOT EXISTS read_retry_count integer NOT NULL DEFAULT 0 CHECK (read_retry_count >= 0),
  ADD COLUMN IF NOT EXISTS rework_retry_count integer NOT NULL DEFAULT 0 CHECK (rework_retry_count >= 0),
  ADD COLUMN IF NOT EXISTS last_failure_digest text CHECK (last_failure_digest IS NULL OR char_length(last_failure_digest) <= 128);

ALTER TABLE monitor_local_events
  ADD COLUMN IF NOT EXISTS decision_key text CHECK (decision_key IS NULL OR char_length(decision_key) <= 200),
  ADD COLUMN IF NOT EXISTS superseded_at timestamptz,
  ADD COLUMN IF NOT EXISTS superseded_by uuid,
  ADD COLUMN IF NOT EXISTS correction_reason text CHECK (correction_reason IS NULL OR char_length(correction_reason) <= 300),
  ADD COLUMN IF NOT EXISTS display_state text NOT NULL DEFAULT 'displayed' CHECK (display_state IN ('pending', 'displayed', 'failed'));

CREATE INDEX IF NOT EXISTS monitor_local_events_decision
  ON monitor_local_events (organization_id, project_id, user_id, decision_key)
  WHERE decision_key IS NOT NULL AND superseded_at IS NULL;
