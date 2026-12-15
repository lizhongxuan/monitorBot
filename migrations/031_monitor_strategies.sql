-- PA-10: one delivery strategy per monitor request. It survives restarts and
-- records who chose it, why, the expected delay and the polling cost.
CREATE TABLE monitor_strategies (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  request_id uuid NOT NULL,
  capability_id uuid NOT NULL,
  collector_id uuid,
  rule_id uuid,
  reused_collector boolean NOT NULL DEFAULT false,
  mode text NOT NULL CHECK (mode IN ('SUBSCRIBE', 'POLL')),
  chosen_by text NOT NULL CHECK (chosen_by IN ('AUTO', 'USER')),
  cadence_seconds integer CHECK (cadence_seconds IS NULL OR cadence_seconds BETWEEN 10 AND 86400),
  expected_latency_seconds integer NOT NULL CHECK (expected_latency_seconds >= 0),
  polls_per_day integer NOT NULL CHECK (polls_per_day >= 0),
  model_calls_per_day integer NOT NULL DEFAULT 0 CHECK (model_calls_per_day >= 0),
  reason text NOT NULL,
  notes jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PAUSED', 'CANCELLED')),
  paused_rule boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by text NOT NULL,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, request_id),
  FOREIGN KEY (organization_id, project_id, request_id) REFERENCES monitor_requests(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, capability_id) REFERENCES capabilities(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, collector_id) REFERENCES collectors(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, rule_id) REFERENCES rules(organization_id, project_id, id)
);
CREATE INDEX monitor_strategies_collector_idx ON monitor_strategies (organization_id, project_id, collector_id)
  WHERE collector_id IS NOT NULL;
ALTER TABLE monitor_strategies ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_strategies FORCE ROW LEVEL SECURITY;
CREATE POLICY app_tenant_scope ON monitor_strategies
  USING (
    organization_id = NULLIF(current_setting('app.org', true), '')::uuid
    AND project_id = NULLIF(current_setting('app.project', true), '')::uuid
  )
  WITH CHECK (
    organization_id = NULLIF(current_setting('app.org', true), '')::uuid
    AND project_id = NULLIF(current_setting('app.project', true), '')::uuid
  );
