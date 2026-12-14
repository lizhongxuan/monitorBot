-- Before this migration approved_version was the pointer used by workers. Preserve
-- that effective state only for previously enabled configurations. Do not expose
-- merely approved drafts to workers during deployment.
ALTER TABLE rules
  ADD COLUMN running_version integer,
  ADD COLUMN running_collector_version_id uuid,
  ADD CONSTRAINT rules_running_version_fk
    FOREIGN KEY (organization_id, project_id, id, running_version)
    REFERENCES rule_versions (organization_id, project_id, rule_id, version)
    DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT rules_running_collector_fk
    FOREIGN KEY (organization_id, project_id, running_collector_version_id)
    REFERENCES collector_versions (organization_id, project_id, id)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE collectors
  ADD COLUMN running_version integer,
  ADD CONSTRAINT collectors_running_version_fk
    FOREIGN KEY (organization_id, project_id, id, running_version)
    REFERENCES collector_versions (organization_id, project_id, collector_id, version)
    DEFERRABLE INITIALLY DEFERRED;

-- Migration runs in a single transaction with exclusive DDL locks. Allow the
-- table owner to backfill all scopes and restore forced RLS before committing.
ALTER TABLE rules NO FORCE ROW LEVEL SECURITY;
ALTER TABLE collectors NO FORCE ROW LEVEL SECURITY;
UPDATE rules SET running_version = approved_version WHERE status IN ('ACTIVE', 'PAUSED');
UPDATE collectors SET running_version = approved_version WHERE status IN ('ACTIVE', 'PAUSED');
SET CONSTRAINTS rules_running_version_fk, collectors_running_version_fk IMMEDIATE;
ALTER TABLE rules FORCE ROW LEVEL SECURITY;
ALTER TABLE collectors FORCE ROW LEVEL SECURITY;

-- Remember the exact collector and capability approved for explicit reuse.
ALTER TABLE rule_versions
  ADD COLUMN reused_collector_version_id uuid,
  ADD COLUMN reused_capability_version integer,
  ADD CONSTRAINT rule_versions_reused_collector_fk
    FOREIGN KEY (organization_id, project_id, reused_collector_version_id)
    REFERENCES collector_versions (organization_id, project_id, id)
    DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE source_events
  ADD COLUMN collector_version_id uuid,
  ADD COLUMN running_rule_version_ids uuid[],
  ADD CONSTRAINT source_events_collector_version_fk
    FOREIGN KEY (organization_id, project_id, collector_version_id)
    REFERENCES collector_versions (organization_id, project_id, id)
    DEFERRABLE INITIALLY DEFERRED;
