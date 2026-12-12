CREATE TABLE organizations (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE projects (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES organizations(id),
  name text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  UNIQUE (organization_id, name)
);

CREATE TABLE project_memberships (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('ADMIN', 'REVIEWER', 'MEMBER', 'VIEWER')),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, project_id, user_id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);

CREATE TABLE monitor_requests (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  submitted_by text NOT NULL,
  title text NOT NULL,
  description text NOT NULL,
  business_domain text NOT NULL DEFAULT '',
  object_type text NOT NULL DEFAULT '',
  scope jsonb NOT NULL DEFAULT '{}'::jsonb,
  time_window jsonb NOT NULL DEFAULT '{}'::jsonb,
  desired_risk text NOT NULL DEFAULT '',
  desired_latency text NOT NULL DEFAULT '',
  source text NOT NULL DEFAULT 'workbench',
  status text NOT NULL DEFAULT 'RECEIVED' CHECK (status IN ('RECEIVED', 'TRIALING', 'GAPS', 'TRIAGED', 'NEEDS_CLARIFICATION', 'READY', 'CLOSED')),
  group_key text,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);
CREATE INDEX monitor_requests_recent_idx ON monitor_requests (organization_id, project_id, created_at DESC);
CREATE INDEX monitor_requests_group_idx ON monitor_requests (organization_id, project_id, group_key) WHERE group_key IS NOT NULL;

CREATE TABLE capabilities (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  name text NOT NULL,
  business_domain text NOT NULL DEFAULT '',
  object_type text NOT NULL DEFAULT '',
  tags text[] NOT NULL DEFAULT '{}',
  source_type text NOT NULL CHECK (source_type IN ('DATA_SOURCE', 'API', 'TOOL', 'SKILL', 'OTHER')),
  source_ref text NOT NULL DEFAULT '',
  scope jsonb NOT NULL DEFAULT '{}'::jsonb,
  input_contract jsonb NOT NULL DEFAULT '{}'::jsonb,
  output_contract jsonb NOT NULL DEFAULT '{}'::jsonb,
  refresh_seconds integer CHECK (refresh_seconds IS NULL OR refresh_seconds > 0),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  credential_ref text,
  owner_user_id text,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('DRAFT', 'ACTIVE', 'AVAILABLE', 'LIMITED', 'DISABLED', 'UNAVAILABLE')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);
CREATE INDEX capabilities_lookup_idx ON capabilities (organization_id, project_id, business_domain, object_type, status);
CREATE INDEX capabilities_tags_idx ON capabilities USING gin (tags);

CREATE TABLE gaps (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  gap_key text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('DATA', 'FIELD', 'RELATION', 'PERMISSION', 'TOOL', 'SKILL', 'FRESHNESS', 'OTHER')),
  title text NOT NULL,
  reason text NOT NULL,
  impact text NOT NULL DEFAULT '',
  recommendation text NOT NULL DEFAULT '',
  related_request_ids uuid[] NOT NULL DEFAULT '{}',
  evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RECHECKING', 'RESOLVED', 'REJECTED')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, gap_key),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);

CREATE TABLE rules (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  name text NOT NULL,
  summary text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'ACTIVE', 'PAUSED', 'RETIRED')),
  current_version integer NOT NULL DEFAULT 1 CHECK (current_version > 0),
  approved_version integer,
  owner_user_id text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);

CREATE TABLE rule_versions (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  definition jsonb NOT NULL,
  skill_ref text,
  severity text NOT NULL DEFAULT 'MEDIUM' CHECK (severity IN ('INFO', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
  notification_policy jsonb NOT NULL DEFAULT '{}'::jsonb,
  review_status text NOT NULL DEFAULT 'PENDING' CHECK (review_status IN ('PENDING', 'APPROVED', 'REJECTED')),
  review_comment text,
  reviewed_by text,
  reviewed_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, rule_id, version),
  FOREIGN KEY (organization_id, project_id, rule_id) REFERENCES rules(organization_id, project_id, id)
);
ALTER TABLE rules ADD CONSTRAINT rules_approved_version_fk
  FOREIGN KEY (organization_id, project_id, id, approved_version)
  REFERENCES rule_versions(organization_id, project_id, rule_id, version)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE collectors (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  name text NOT NULL,
  source_type text NOT NULL,
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'ACTIVE', 'PAUSED', 'RETIRED')),
  current_version integer NOT NULL DEFAULT 1 CHECK (current_version > 0),
  approved_version integer,
  owner_user_id text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);

CREATE TABLE collector_versions (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  collector_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  definition jsonb NOT NULL,
  credential_ref text,
  cadence_seconds integer CHECK (cadence_seconds IS NULL OR cadence_seconds > 0),
  review_status text NOT NULL DEFAULT 'PENDING' CHECK (review_status IN ('PENDING', 'APPROVED', 'REJECTED')),
  review_comment text,
  reviewed_by text,
  reviewed_at timestamptz,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, collector_id, version),
  FOREIGN KEY (organization_id, project_id, collector_id) REFERENCES collectors(organization_id, project_id, id)
);
ALTER TABLE collectors ADD CONSTRAINT collectors_approved_version_fk
  FOREIGN KEY (organization_id, project_id, id, approved_version)
  REFERENCES collector_versions(organization_id, project_id, collector_id, version)
  DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE source_events (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  source_id text NOT NULL,
  source_event_id text NOT NULL,
  event_key text NOT NULL,
  object_ref text NOT NULL DEFAULT '',
  happened_at timestamptz,
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, source_id, source_event_id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);

CREATE TABLE monitor_events (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  event_key text NOT NULL,
  source_event_id uuid,
  title text NOT NULL,
  object_type text NOT NULL DEFAULT '',
  object_ref text NOT NULL DEFAULT '',
  severity text NOT NULL DEFAULT 'MEDIUM' CHECK (severity IN ('INFO', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ACKNOWLEDGED', 'RESOLVED', 'SILENCED')),
  rule_version_id uuid NOT NULL,
  collector_version_id uuid,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  occurrence_count integer NOT NULL DEFAULT 1 CHECK (occurrence_count > 0),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, event_key, rule_version_id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id),
  FOREIGN KEY (organization_id, project_id, source_event_id) REFERENCES source_events(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, rule_version_id) REFERENCES rule_versions(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, collector_version_id) REFERENCES collector_versions(organization_id, project_id, id)
);
CREATE INDEX monitor_events_recent_idx ON monitor_events (organization_id, project_id, last_seen_at DESC);
CREATE INDEX monitor_events_status_idx ON monitor_events (organization_id, project_id, status, severity);

CREATE TABLE tickets (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  event_id uuid NOT NULL,
  business_key text NOT NULL,
  title text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('INFO', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS', 'SILENCED', 'RESOLVED', 'CLOSED')),
  assignee_user_id text,
  opened_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, event_id, business_key),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id),
  FOREIGN KEY (organization_id, project_id, event_id) REFERENCES monitor_events(organization_id, project_id, id)
);

CREATE TABLE ticket_actions (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  ticket_id uuid NOT NULL,
  user_id text NOT NULL,
  action text NOT NULL CHECK (action IN ('ACKNOWLEDGE', 'START', 'SILENCE', 'RESOLVE', 'REOPEN', 'COMMENT')),
  comment text NOT NULL DEFAULT '',
  expected_version integer NOT NULL CHECK (expected_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id),
  FOREIGN KEY (organization_id, project_id, ticket_id) REFERENCES tickets(organization_id, project_id, id)
);
CREATE INDEX ticket_actions_recent_idx ON ticket_actions (organization_id, project_id, ticket_id, created_at DESC);

CREATE TABLE verdicts (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  event_id uuid NOT NULL,
  ticket_id uuid,
  rule_version_id uuid,
  outcome text NOT NULL CHECK (outcome IN ('PASS', 'RISK', 'UNKNOWN')),
  reason text NOT NULL,
  model_id text,
  model_version text,
  evidence_ids uuid[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id),
  FOREIGN KEY (organization_id, project_id, event_id) REFERENCES monitor_events(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, ticket_id) REFERENCES tickets(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, rule_version_id) REFERENCES rule_versions(organization_id, project_id, id)
);

CREATE TABLE evidence (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  event_id uuid NOT NULL,
  ticket_id uuid,
  verdict_id uuid,
  source_id text NOT NULL,
  source_ref text NOT NULL DEFAULT '',
  captured_at timestamptz NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT now(),
  content jsonb NOT NULL,
  content_sha256 char(64) NOT NULL,
  stale_at timestamptz,
  authorization_ref text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id),
  FOREIGN KEY (organization_id, project_id, event_id) REFERENCES monitor_events(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, ticket_id) REFERENCES tickets(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, verdict_id) REFERENCES verdicts(organization_id, project_id, id)
);
CREATE INDEX evidence_event_idx ON evidence (organization_id, project_id, event_id, captured_at DESC);

CREATE TABLE notifications (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  ticket_id uuid NOT NULL,
  notification_key text NOT NULL,
  channel text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'SENDING', 'DELIVERED', 'FAILED', 'UNKNOWN', 'SILENCED')),
  summary jsonb NOT NULL,
  delivery_ref text,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, notification_key),
  FOREIGN KEY (organization_id, project_id, ticket_id) REFERENCES tickets(organization_id, project_id, id)
);

CREATE TABLE operations (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  operation_type text NOT NULL,
  status text NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'RUNNING', 'SUBMITTING', 'WAITING_APPROVAL', 'SUBMIT_UNKNOWN', 'DONE', 'FAILED')),
  input jsonb NOT NULL DEFAULT '{}'::jsonb,
  result jsonb,
  error jsonb,
  progress jsonb NOT NULL DEFAULT '{}'::jsonb,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);
CREATE INDEX operations_recent_idx ON operations (organization_id, project_id, created_at DESC);

CREATE TABLE jobs (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  operation_id uuid,
  kind text NOT NULL,
  aggregate_type text NOT NULL,
  aggregate_id uuid,
  dedupe_key text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'RUNNING', 'SUBMITTING', 'WAITING_APPROVAL', 'SUBMIT_UNKNOWN', 'DONE', 'FAILED')),
  priority smallint NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  lease_owner text,
  lease_token uuid,
  lease_until timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 8 CHECK (max_attempts > 0),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  last_error jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id),
  FOREIGN KEY (organization_id, project_id, operation_id) REFERENCES operations(organization_id, project_id, id),
  CHECK ((lease_token IS NULL AND lease_owner IS NULL AND lease_until IS NULL) OR
         (lease_token IS NOT NULL AND lease_owner IS NOT NULL AND lease_until IS NOT NULL))
);
CREATE UNIQUE INDEX jobs_dedupe_idx ON jobs (organization_id, project_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX jobs_ready_idx ON jobs (organization_id, project_id, priority DESC, available_at, created_at)
  WHERE status IN ('QUEUED', 'RUNNING');

CREATE TABLE idempotency_keys (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  operation_type text NOT NULL,
  request_id text NOT NULL,
  request_sha256 char(64) NOT NULL,
  response_status integer,
  response_body jsonb,
  resource_type text,
  resource_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (organization_id, project_id, user_id, operation_type, request_id),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id),
  CHECK ((completed_at IS NULL AND response_status IS NULL AND response_body IS NULL) OR
         (completed_at IS NOT NULL AND response_status IS NOT NULL AND response_body IS NOT NULL))
);

CREATE TABLE audit_log (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  action text NOT NULL,
  object_type text NOT NULL,
  object_id text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('ALLOWED', 'DENIED', 'SUCCEEDED', 'FAILED')),
  authorization_ref text NOT NULL DEFAULT '',
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);
CREATE INDEX audit_log_recent_idx ON audit_log (organization_id, project_id, occurred_at DESC);

CREATE TABLE outbox_events (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  event_type text NOT NULL,
  aggregate_type text NOT NULL,
  aggregate_id uuid NOT NULL,
  dedupe_key text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PUBLISHING', 'PUBLISHED', 'FAILED')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  available_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  published_at timestamptz,
  UNIQUE (organization_id, project_id, dedupe_key),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version text PRIMARY KEY,
  checksum char(64) NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'organizations', 'projects', 'project_memberships', 'monitor_requests', 'capabilities',
    'gaps', 'rules', 'rule_versions', 'collectors', 'collector_versions', 'source_events',
    'monitor_events', 'tickets', 'ticket_actions', 'verdicts', 'evidence', 'notifications', 'operations', 'jobs',
    'idempotency_keys', 'audit_log', 'outbox_events'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', table_name);
  END LOOP;

  CREATE POLICY organizations_app_scope ON organizations
    USING (id = NULLIF(current_setting('app.org', true), '')::uuid)
    WITH CHECK (id = NULLIF(current_setting('app.org', true), '')::uuid);
  CREATE POLICY projects_app_scope ON projects
    USING (organization_id = NULLIF(current_setting('app.org', true), '')::uuid
       AND id = NULLIF(current_setting('app.project', true), '')::uuid)
    WITH CHECK (organization_id = NULLIF(current_setting('app.org', true), '')::uuid
       AND id = NULLIF(current_setting('app.project', true), '')::uuid);
  FOREACH table_name IN ARRAY ARRAY[
    'project_memberships', 'monitor_requests', 'capabilities', 'gaps', 'rules', 'rule_versions',
    'collectors', 'collector_versions', 'source_events', 'monitor_events', 'tickets', 'ticket_actions', 'verdicts', 'evidence',
    'notifications', 'operations', 'jobs', 'idempotency_keys', 'audit_log', 'outbox_events'
  ] LOOP
    EXECUTE format(
      'CREATE POLICY app_tenant_scope ON %I USING (' ||
      'organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND ' ||
      'project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid' ||
      ') WITH CHECK (' ||
      'organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND ' ||
      'project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid' ||
      ')', table_name
    );
  END LOOP;
END $$;
