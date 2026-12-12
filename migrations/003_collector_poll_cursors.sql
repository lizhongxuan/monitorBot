CREATE TABLE collector_poll_cursors (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  collector_id uuid NOT NULL,
  collector_version integer NOT NULL CHECK (collector_version > 0),
  capability_id uuid NOT NULL,
  source_fingerprint char(64) NOT NULL CHECK (source_fingerprint ~ '^[0-9a-f]{64}$'),
  cursor text,
  last_page_at timestamptz,
  last_source_observed_at timestamptz,
  last_success_at timestamptz,
  last_error_code text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, project_id, collector_id, collector_version, capability_id, source_fingerprint),
  FOREIGN KEY (organization_id, project_id, collector_id, collector_version)
    REFERENCES collector_versions(organization_id, project_id, collector_id, version),
  FOREIGN KEY (organization_id, project_id, capability_id)
    REFERENCES capabilities(organization_id, project_id, id)
);

ALTER TABLE collector_poll_cursors ENABLE ROW LEVEL SECURITY;
ALTER TABLE collector_poll_cursors FORCE ROW LEVEL SECURITY;
CREATE POLICY app_tenant_scope ON collector_poll_cursors
  USING (
    organization_id = NULLIF(current_setting('app.org', true), '')::uuid
    AND project_id = NULLIF(current_setting('app.project', true), '')::uuid
  )
  WITH CHECK (
    organization_id = NULLIF(current_setting('app.org', true), '')::uuid
    AND project_id = NULLIF(current_setting('app.project', true), '')::uuid
  );
