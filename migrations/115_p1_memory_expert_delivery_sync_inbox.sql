-- OPT-10..OPT-14: memory provenance & taxonomy, developer expert versions & outcomes,
-- multi-artifact R&D delivery dependency graph & single-writer copy lock,
-- single-item scoped resource sync, and unified daily inbox triage.

ALTER TABLE monitor_preferences
  ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT 'preference'
    CHECK (category IN ('fact', 'preference', 'decision', 'inference')),
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  ADD COLUMN IF NOT EXISTS expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS review_condition text CHECK (review_condition IS NULL OR char_length(review_condition) <= 240),
  ADD COLUMN IF NOT EXISTS confidence real CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  ADD COLUMN IF NOT EXISTS counter_evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS confirmed boolean NOT NULL DEFAULT true;

CREATE TABLE monitor_memory_exposures (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  target_type text NOT NULL CHECK (target_type IN ('chat_turn', 'task_attempt', 'local_case')),
  target_id uuid NOT NULL,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  memory_epoch bigint NOT NULL DEFAULT 0,
  candidates jsonb NOT NULL DEFAULT '[]'::jsonb,
  injected jsonb NOT NULL DEFAULT '[]'::jsonb,
  cited jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id, id)
);
CREATE INDEX monitor_memory_exposures_target
  ON monitor_memory_exposures (organization_id, project_id, user_id, target_type, target_id, created_at DESC);

CREATE TABLE monitor_expert_versions (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  slug text NOT NULL CHECK (char_length(slug) BETWEEN 1 AND 80),
  version integer NOT NULL CHECK (version > 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'active', 'disabled', 'retired')),
  manifest jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  disabled_at timestamptz,
  disable_reason text CHECK (disable_reason IS NULL OR char_length(disable_reason) <= 240),
  PRIMARY KEY (organization_id, project_id, user_id, id),
  UNIQUE (organization_id, project_id, user_id, slug, version)
);

CREATE TABLE monitor_expert_outcomes (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  expert_version_id uuid NOT NULL,
  task_id uuid,
  verdict text NOT NULL CHECK (verdict IN ('adopted', 'modified', 'rejected')),
  modification_note text CHECK (modification_note IS NULL OR char_length(modification_note) <= 500),
  follow_up_result text CHECK (follow_up_result IS NULL OR char_length(follow_up_result) <= 500),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id, id),
  FOREIGN KEY (organization_id, project_id, user_id, expert_version_id)
    REFERENCES monitor_expert_versions(organization_id, project_id, user_id, id) ON DELETE CASCADE
);

CREATE TABLE monitor_delivery_items (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL,
  item_key text NOT NULL CHECK (char_length(item_key) BETWEEN 1 AND 120),
  kind text NOT NULL CHECK (kind IN ('requirement', 'contract', 'code', 'sample', 'report', 'draft', 'question')),
  owner_ref text CHECK (owner_ref IS NULL OR char_length(owner_ref) <= 200),
  owner_role text CHECK (owner_role IS NULL OR char_length(owner_role) <= 120),
  version_hash text CHECK (version_hash IS NULL OR char_length(version_hash) <= 128),
  depends_on jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending', 'waiting_reply', 'ready', 'verified', 'stale', 'blocked_missing_source', 'closed'
  )),
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  draft_path text CHECK (draft_path IS NULL OR char_length(draft_path) <= 400),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id, id),
  UNIQUE (organization_id, project_id, user_id, task_id, item_key),
  FOREIGN KEY (organization_id, project_id, user_id, task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE
);

CREATE TABLE monitor_copy_locks (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  copy_key text NOT NULL CHECK (char_length(copy_key) BETWEEN 1 AND 240),
  writer_task_id uuid NOT NULL,
  acquired_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (organization_id, project_id, user_id, copy_key)
);

CREATE TABLE monitor_resource_sync_grants (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  app_slug text NOT NULL CHECK (char_length(app_slug) BETWEEN 1 AND 60),
  mcp_server_name text NOT NULL CHECK (char_length(mcp_server_name) BETWEEN 1 AND 120),
  account_ref text NOT NULL CHECK (char_length(account_ref) BETWEEN 1 AND 200),
  resource_type text NOT NULL CHECK (resource_type IN ('issue', 'page', 'thread', 'local_copy')),
  resource_id text NOT NULL CHECK (char_length(resource_id) BETWEEN 1 AND 200),
  allowed_tools jsonb NOT NULL DEFAULT '[]'::jsonb,
  allowed_params jsonb NOT NULL DEFAULT '{}'::jsonb,
  mode text NOT NULL DEFAULT 'once' CHECK (mode IN ('once', 'watch')),
  cadence_seconds integer CHECK (cadence_seconds IS NULL OR cadence_seconds > 0),
  max_reads integer CHECK (max_reads IS NULL OR max_reads > 0),
  used_reads integer NOT NULL DEFAULT 0 CHECK (used_reads >= 0),
  task_id uuid,
  task_revision integer NOT NULL DEFAULT 1 CHECK (task_revision > 0),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoke_reason text CHECK (revoke_reason IS NULL OR char_length(revoke_reason) <= 200),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id, id)
);

CREATE TABLE monitor_item_sync_state (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  grant_id uuid NOT NULL,
  account_ref text NOT NULL,
  resource_id text NOT NULL,
  baseline_at timestamptz,
  cursor text,
  last_status text NOT NULL DEFAULT 'ok_no_new' CHECK (last_status IN (
    'ok_no_new', 'ok_updated', 'partial_page', 'disconnected', 'unauthorized', 'stopped'
  )),
  last_checked_at timestamptz,
  next_check_at timestamptz,
  last_error text CHECK (last_error IS NULL OR char_length(last_error) <= 300),
  PRIMARY KEY (organization_id, project_id, user_id, grant_id),
  FOREIGN KEY (organization_id, project_id, user_id, grant_id)
    REFERENCES monitor_resource_sync_grants(organization_id, project_id, user_id, id) ON DELETE CASCADE
);

CREATE TABLE monitor_item_records (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  grant_id uuid NOT NULL,
  account_ref text NOT NULL,
  resource_id text NOT NULL,
  thread_id text NOT NULL DEFAULT '',
  external_id text NOT NULL,
  version_hash text NOT NULL,
  author_ref text,
  author_name text,
  body text NOT NULL DEFAULT '',
  source_at timestamptz,
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  quarantined boolean NOT NULL DEFAULT false,
  PRIMARY KEY (organization_id, project_id, user_id, id),
  UNIQUE (organization_id, project_id, user_id, account_ref, resource_id, thread_id, external_id, version_hash)
);

CREATE TABLE monitor_inbox_items (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  source_kind text NOT NULL CHECK (char_length(source_kind) BETWEEN 1 AND 60),
  account_ref text NOT NULL DEFAULT '',
  external_id text NOT NULL CHECK (char_length(external_id) BETWEEN 1 AND 200),
  sender_id text NOT NULL DEFAULT '',
  sender_name text NOT NULL DEFAULT '',
  is_owner boolean NOT NULL DEFAULT false,
  raw_ref text NOT NULL DEFAULT '' CHECK (char_length(raw_ref) <= 400),
  raw_excerpt text NOT NULL DEFAULT '' CHECK (char_length(raw_excerpt) <= 1000),
  triage_status text NOT NULL DEFAULT 'pending' CHECK (triage_status IN ('pending', 'archived', 'linked', 'candidate')),
  linked_task_id uuid,
  linked_decision_id uuid,
  model_reason text CHECK (model_reason IS NULL OR char_length(model_reason) <= 300),
  user_corrected boolean NOT NULL DEFAULT false,
  source_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id, id),
  UNIQUE (organization_id, project_id, user_id, source_kind, account_ref, external_id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'monitor_memory_exposures',
    'monitor_expert_versions',
    'monitor_expert_outcomes',
    'monitor_delivery_items',
    'monitor_copy_locks',
    'monitor_resource_sync_grants',
    'monitor_item_sync_state',
    'monitor_item_records',
    'monitor_inbox_items'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY owner ON %I USING (
      organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND
      project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid AND
      user_id = current_setting(''app.user'', true))', t);
  END LOOP;
END $$;
