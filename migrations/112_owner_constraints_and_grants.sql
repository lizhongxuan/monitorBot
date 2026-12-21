-- OPT-01, OPT-02, OPT-04: structured owner constraints (explicit refusals/prohibitions),
-- scoped grant bounds (read-once vs continuous, cadence, resource/account binding),
-- and channel send receipt inspection metadata.

CREATE TABLE monitor_owner_constraints (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN (
    'no_remind', 'no_suggest', 'no_execute',
    'stop_check', 'stop_follow', 'no_store_category'
  )),
  scope_type text NOT NULL CHECK (scope_type IN ('global', 'project', 'task', 'local_case', 'topic')),
  scope_ref text NOT NULL DEFAULT '' CHECK (char_length(scope_ref) <= 200),
  subject text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 240),
  quote text NOT NULL DEFAULT '' CHECK (char_length(quote) <= 240),
  chat_id uuid,
  turn_id uuid REFERENCES monitor_chat_turns(id) ON DELETE SET NULL,
  expires_at timestamptz,
  exception_once_ref text CHECK (exception_once_ref IS NULL OR char_length(exception_once_ref) <= 200),
  exception_once_used_at timestamptz,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'expired')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id, id)
);

CREATE INDEX monitor_owner_constraints_active
  ON monitor_owner_constraints (organization_id, project_id, user_id, kind, scope_type, scope_ref)
  WHERE status = 'active';

ALTER TABLE monitor_grants
  ADD COLUMN IF NOT EXISTS mode text NOT NULL DEFAULT 'continuous' CHECK (mode IN ('once', 'continuous')),
  ADD COLUMN IF NOT EXISTS max_uses integer CHECK (max_uses IS NULL OR max_uses > 0),
  ADD COLUMN IF NOT EXISTS used_count integer NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  ADD COLUMN IF NOT EXISTS cadence_seconds integer CHECK (cadence_seconds IS NULL OR cadence_seconds > 0),
  ADD COLUMN IF NOT EXISTS account_ref text CHECK (account_ref IS NULL OR char_length(account_ref) <= 200),
  ADD COLUMN IF NOT EXISTS resource_ref text CHECK (resource_ref IS NULL OR char_length(resource_ref) <= 300),
  ADD COLUMN IF NOT EXISTS purpose text CHECK (purpose IS NULL OR char_length(purpose) <= 240),
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1 CHECK (version > 0);

ALTER TABLE monitor_channel_sends
  ADD COLUMN IF NOT EXISTS provider_ref text CHECK (provider_ref IS NULL OR char_length(provider_ref) <= 240),
  ADD COLUMN IF NOT EXISTS receipt_checked_at timestamptz;

ALTER TABLE monitor_owner_constraints ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_owner_constraints FORCE ROW LEVEL SECURITY;
CREATE POLICY owner ON monitor_owner_constraints USING (
  organization_id = NULLIF(current_setting('app.org', true), '')::uuid AND
  project_id = NULLIF(current_setting('app.project', true), '')::uuid AND
  user_id = current_setting('app.user', true));
