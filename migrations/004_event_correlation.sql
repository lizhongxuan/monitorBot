ALTER TABLE monitor_events ADD COLUMN correlation_key text;
UPDATE monitor_events
   SET correlation_key = octet_length(object_type)::text || ':' || object_type
     || octet_length(object_ref)::text || ':' || object_ref
 WHERE correlation_key IS NULL;

CREATE INDEX monitor_events_active_correlation_idx
  ON monitor_events (organization_id, project_id, correlation_key, rule_version_id)
  WHERE correlation_key IS NOT NULL AND status IN ('OPEN', 'ACKNOWLEDGED', 'SILENCED');

CREATE TABLE monitor_event_sources (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  event_id uuid NOT NULL,
  source_event_id uuid NOT NULL,
  rule_version_id uuid NOT NULL,
  linked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, project_id, source_event_id, rule_version_id),
  FOREIGN KEY (organization_id, project_id, event_id)
    REFERENCES monitor_events(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, source_event_id)
    REFERENCES source_events(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, rule_version_id)
    REFERENCES rule_versions(organization_id, project_id, id)
);

INSERT INTO monitor_event_sources (organization_id, project_id, event_id, source_event_id, rule_version_id, linked_at)
SELECT DISTINCT ON (organization_id, project_id, source_event_id, rule_version_id)
       organization_id, project_id, id, source_event_id, rule_version_id, first_seen_at
  FROM monitor_events
 WHERE source_event_id IS NOT NULL
 ORDER BY organization_id, project_id, source_event_id, rule_version_id, first_seen_at, id;

ALTER TABLE monitor_event_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_event_sources FORCE ROW LEVEL SECURITY;
CREATE POLICY app_tenant_scope ON monitor_event_sources
  USING (
    organization_id = NULLIF(current_setting('app.org', true), '')::uuid
    AND project_id = NULLIF(current_setting('app.project', true), '')::uuid
  )
  WITH CHECK (
    organization_id = NULLIF(current_setting('app.org', true), '')::uuid
    AND project_id = NULLIF(current_setting('app.project', true), '')::uuid
  );
