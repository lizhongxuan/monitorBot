ALTER TABLE tickets
  ADD COLUMN silenced_from_event_status text CHECK (silenced_from_event_status IN ('OPEN', 'ACKNOWLEDGED'));
