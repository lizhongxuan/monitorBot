-- Fence out older GETs even when the latest observation didn't change a value.
ALTER TABLE capabilities ADD COLUMN plugin_poll_generation bigint NOT NULL DEFAULT 0;
ALTER TABLE source_events ADD COLUMN snapshot_sequence bigint CHECK (snapshot_sequence > 0);
CREATE INDEX source_object_history ON source_events
  (organization_id, project_id, source_id, object_ref, snapshot_sequence DESC NULLS LAST)
  WHERE collector_version_id IS NOT NULL;
