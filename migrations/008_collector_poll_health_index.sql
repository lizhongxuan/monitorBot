CREATE INDEX audit_log_collector_poll_latest_idx
  ON audit_log (organization_id, project_id, object_id, occurred_at DESC, id DESC)
  INCLUDE (outcome)
  WHERE action = 'collector.poll' AND outcome IN ('SUCCEEDED', 'FAILED');
