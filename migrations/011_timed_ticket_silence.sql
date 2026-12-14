ALTER TABLE tickets
  ADD COLUMN silenced_until timestamptz,
  ADD COLUMN silenced_from_status text CHECK (silenced_from_status IN ('OPEN', 'ACKNOWLEDGED', 'IN_PROGRESS'));

CREATE INDEX tickets_silence_expiry_idx
  ON tickets (organization_id, project_id, silenced_until)
  WHERE status = 'SILENCED' AND silenced_until IS NOT NULL;
