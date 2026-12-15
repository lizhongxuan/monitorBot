-- PA-13: intervals in which a collector did not read its source (sleep,
-- shutdown, source errors), and whether they were backfilled or stay missing.
CREATE TABLE collector_coverage_gaps (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  collector_id uuid NOT NULL,
  capability_id uuid NOT NULL,
  gap_start timestamptz NOT NULL,
  gap_end timestamptz NOT NULL,
  cause text NOT NULL CHECK (cause IN ('OFFLINE', 'SOURCE_ERROR')),
  status text NOT NULL CHECK (status IN ('BACKFILLING', 'BACKFILLED', 'MISSING')),
  reason text NOT NULL,
  backfilled_events integer NOT NULL DEFAULT 0 CHECK (backfilled_events >= 0),
  detected_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  CHECK (gap_end > gap_start),
  UNIQUE (organization_id, project_id, collector_id, gap_start),
  FOREIGN KEY (organization_id, project_id, collector_id) REFERENCES collectors(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, capability_id) REFERENCES capabilities(organization_id, project_id, id)
);
CREATE INDEX collector_coverage_gaps_recent_idx
  ON collector_coverage_gaps (organization_id, project_id, collector_id, gap_start DESC);
ALTER TABLE collector_coverage_gaps ENABLE ROW LEVEL SECURITY;
ALTER TABLE collector_coverage_gaps FORCE ROW LEVEL SECURITY;
CREATE POLICY app_tenant_scope ON collector_coverage_gaps
  USING (
    organization_id = NULLIF(current_setting('app.org', true), '')::uuid
    AND project_id = NULLIF(current_setting('app.project', true), '')::uuid
  )
  WITH CHECK (
    organization_id = NULLIF(current_setting('app.org', true), '')::uuid
    AND project_id = NULLIF(current_setting('app.project', true), '')::uuid
  );
