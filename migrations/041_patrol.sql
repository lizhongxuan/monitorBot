-- PA-16 (line E): patrol runs, the faults they find, and the one repair task per fault.
-- A patrol never calls a model; model_calls stays 0 and is kept as evidence.
CREATE TABLE monitor_patrol_runs (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  bucket text NOT NULL CHECK (char_length(bucket) BETWEEN 1 AND 80),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  checks jsonb NOT NULL DEFAULT '[]'::jsonb,
  opened integer NOT NULL DEFAULT 0 CHECK (opened >= 0),
  merged integer NOT NULL DEFAULT 0 CHECK (merged >= 0),
  recovered integer NOT NULL DEFAULT 0 CHECK (recovered >= 0),
  model_calls integer NOT NULL DEFAULT 0 CHECK (model_calls = 0),
  UNIQUE (organization_id, project_id, bucket),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id)
);

-- One row per fault. fault_key = collector + kind + start bucket; a fault still
-- seen by later patrols is merged into its open row instead of reported again.
CREATE TABLE monitor_patrol_faults (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  fault_key text NOT NULL CHECK (char_length(fault_key) BETWEEN 1 AND 200),
  collector_id uuid,
  kind text NOT NULL CHECK (kind IN ('SILENT', 'FIELD_CHANGE', 'AUTHORIZATION', 'CURSOR', 'DELIVERY')),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RECOVERED')),
  started_at timestamptz NOT NULL,
  last_trusted_at timestamptz,
  detected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  recovered_at timestamptz,
  occurrences integer NOT NULL DEFAULT 1 CHECK (occurrences > 0),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  impact jsonb NOT NULL DEFAULT '{}'::jsonb,
  recovery jsonb,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, fault_key),
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id),
  FOREIGN KEY (organization_id, project_id, collector_id) REFERENCES collectors(organization_id, project_id, id)
);
CREATE UNIQUE INDEX monitor_patrol_faults_one_open ON monitor_patrol_faults
  (organization_id, project_id, COALESCE(collector_id, '00000000-0000-0000-0000-000000000000'::uuid), kind)
  WHERE status = 'OPEN';

-- Fault -> repair task. Kept apart from monitor_task_monitors so a repair task
-- never replaces the task a rule was set up for.
CREATE TABLE monitor_fault_fix_tasks (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  fault_id uuid NOT NULL,
  user_id text NOT NULL,
  task_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, fault_id),
  FOREIGN KEY (organization_id, project_id, fault_id) REFERENCES monitor_patrol_faults(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, user_id, task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['monitor_patrol_runs', 'monitor_patrol_faults', 'monitor_fault_fix_tasks'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY app_tenant_scope ON %I USING (' ||
      'organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND ' ||
      'project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid' ||
      ') WITH CHECK (' ||
      'organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND ' ||
      'project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid)', t);
  END LOOP;
END $$;
