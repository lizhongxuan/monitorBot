-- Global worker coordination metadata only. Tenant job and business rows stay
-- behind their existing organization/project RLS policies.
CREATE TABLE monitor_scheduler_state (
  scheduler_key text PRIMARY KEY CHECK (length(scheduler_key) BETWEEN 1 AND 128),
  last_organization_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE monitor_scheduler_project_state (
  scheduler_key text NOT NULL REFERENCES monitor_scheduler_state(scheduler_key) ON DELETE CASCADE,
  organization_id uuid NOT NULL,
  last_project_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scheduler_key, organization_id)
);

COMMENT ON TABLE monitor_scheduler_state IS
  'Cross-worker equal-weight organization turn cursor; contains no tenant tasks or business data.';
COMMENT ON TABLE monitor_scheduler_project_state IS
  'Project turn cursor within an organization; contains scheduling metadata only.';
