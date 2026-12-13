ALTER TABLE source_events
  ADD COLUMN capability_version integer;

ALTER TABLE source_events
  ADD CONSTRAINT source_events_capability_version_positive
  CHECK (capability_version IS NULL OR capability_version > 0);
