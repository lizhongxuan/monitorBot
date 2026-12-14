-- One immutable pairing per trial. Admission to the running set is a separate decision.
CREATE TABLE connection_trials (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  rule_version_id uuid NOT NULL,
  collector_version_id uuid NOT NULL,
  capability_id uuid NOT NULL,
  capability_version integer NOT NULL,
  user_ref text NOT NULL,
  window_minutes integer NOT NULL CHECK (window_minutes BETWEEN 1 AND 60),
  threshold integer NOT NULL CHECK (threshold BETWEEN 2 AND 30),
  originals jsonb NOT NULL,
  trial jsonb NOT NULL,
  verification jsonb,
  verified_at timestamptz,
  PRIMARY KEY (organization_id, project_id, rule_version_id),
  FOREIGN KEY (organization_id, project_id, rule_version_id) REFERENCES rule_versions(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, collector_version_id) REFERENCES collector_versions(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, capability_id) REFERENCES capabilities(organization_id, project_id, id)
);
ALTER TABLE connection_trials ENABLE ROW LEVEL SECURITY;
ALTER TABLE connection_trials FORCE ROW LEVEL SECURITY;
CREATE POLICY app_tenant_scope ON connection_trials USING (
  organization_id = NULLIF(current_setting('app.org',true),'')::uuid
  AND project_id = NULLIF(current_setting('app.project',true),'')::uuid
);
CREATE INDEX connection_attempt_window ON source_events
  (organization_id, project_id, source_id, collector_version_id, happened_at)
  WHERE payload->>'objectType' = 'connection_attempt';
