-- PA-17 (line E): the owner's standing permission to fix a renamed field on one
-- rule without asking each time, and the evidence of every automatic attempt.
-- A grant covers one rule and a fixed set of its fields. It only allows a pure
-- field-name change: comparators, thresholds, units and time windows must stay
-- the same (checked in code against v1/v2). Creating one needs the local browser.
CREATE TABLE monitor_field_remap_grants (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  fields text[] NOT NULL CHECK (cardinality(fields) BETWEEN 1 AND 20),
  rule_version integer NOT NULL CHECK (rule_version > 0),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_by text,
  revoked_at timestamptz,
  UNIQUE (organization_id, project_id, id),
  CHECK ((status = 'REVOKED') = (revoked_at IS NOT NULL)),
  FOREIGN KEY (organization_id, project_id, rule_id) REFERENCES rules(organization_id, project_id, id)
);
CREATE UNIQUE INDEX monitor_field_remap_grants_one_active
  ON monitor_field_remap_grants (organization_id, project_id, rule_id) WHERE status = 'ACTIVE';

-- One automatic attempt per fault and rule. checks = the parallel re-verification;
-- diff = v1 -> v2; evidence = what ran before and after, and any rollback.
CREATE TABLE monitor_field_remap_runs (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  fault_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  grant_id uuid,
  mapping jsonb NOT NULL,
  from_version integer NOT NULL CHECK (from_version > 0),
  to_version integer CHECK (to_version > 0),
  status text NOT NULL CHECK (status IN ('FAILED', 'NEEDS_CONFIRM', 'SWITCH_FAILED', 'SWITCHED', 'ROLLED_BACK')),
  reason text NOT NULL DEFAULT '' CHECK (char_length(reason) <= 2000),
  checks jsonb NOT NULL DEFAULT '[]'::jsonb,
  diff jsonb NOT NULL DEFAULT '[]'::jsonb,
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (organization_id, project_id, id),
  UNIQUE (organization_id, project_id, fault_id, rule_id),
  FOREIGN KEY (organization_id, project_id, fault_id) REFERENCES monitor_patrol_faults(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, rule_id) REFERENCES rules(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, grant_id) REFERENCES monitor_field_remap_grants(organization_id, project_id, id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['monitor_field_remap_grants', 'monitor_field_remap_runs'] LOOP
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
