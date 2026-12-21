-- The application and the worker run in different processes. Neither may lose a
-- pending refusal on restart. Persist only the member, kind and retry fingerprint.
CREATE TABLE monitor_constraint_failures (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, user_id text NOT NULL,
  fingerprint text NOT NULL, kind text NOT NULL, failed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id,project_id,user_id,fingerprint),
  FOREIGN KEY (organization_id,project_id,user_id) REFERENCES project_memberships(organization_id,project_id,user_id) ON DELETE CASCADE
);
ALTER TABLE monitor_constraint_failures ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_constraint_failures FORCE ROW LEVEL SECURITY;
CREATE POLICY owner ON monitor_constraint_failures USING (
  organization_id = NULLIF(current_setting('app.org', true), '')::uuid AND
  project_id = NULLIF(current_setting('app.project', true), '')::uuid AND
  user_id = current_setting('app.user', true));

ALTER TABLE monitor_grants ADD COLUMN last_used_at timestamptz;
ALTER TABLE monitor_resource_sync_grants ADD COLUMN last_read_at timestamptz;
