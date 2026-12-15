-- PA-11: a rule version and a collector version are switched together.
-- A candidate never touches the running pair until its pre-check passes.
CREATE TABLE monitor_config_combinations (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  rule_version integer NOT NULL,
  collector_id uuid NOT NULL,
  collector_version integer NOT NULL,
  status text NOT NULL DEFAULT 'CANDIDATE'
    CHECK (status IN ('CANDIDATE', 'ACTIVE', 'SUPERSEDED', 'EXPIRED', 'FAILED', 'DISCARDED')),
  diff jsonb NOT NULL DEFAULT '[]'::jsonb,
  snapshot jsonb NOT NULL,
  precheck jsonb,
  previous_id uuid,
  expires_at timestamptz NOT NULL,
  activated_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, rule_id, rule_version)
    REFERENCES rule_versions(organization_id, project_id, rule_id, version),
  FOREIGN KEY (organization_id, project_id, collector_id, collector_version)
    REFERENCES collector_versions(organization_id, project_id, collector_id, version),
  FOREIGN KEY (organization_id, project_id, previous_id)
    REFERENCES monitor_config_combinations(organization_id, project_id, id)
);
CREATE UNIQUE INDEX monitor_config_combinations_one_active
  ON monitor_config_combinations (organization_id, project_id, rule_id) WHERE status = 'ACTIVE';
CREATE UNIQUE INDEX monitor_config_combinations_one_candidate
  ON monitor_config_combinations (organization_id, project_id, rule_id) WHERE status = 'CANDIDATE';
ALTER TABLE monitor_config_combinations ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_config_combinations FORCE ROW LEVEL SECURITY;
CREATE POLICY app_tenant_scope ON monitor_config_combinations
  USING (
    organization_id = NULLIF(current_setting('app.org', true), '')::uuid
    AND project_id = NULLIF(current_setting('app.project', true), '')::uuid
  )
  WITH CHECK (
    organization_id = NULLIF(current_setting('app.org', true), '')::uuid
    AND project_id = NULLIF(current_setting('app.project', true), '')::uuid
  );
