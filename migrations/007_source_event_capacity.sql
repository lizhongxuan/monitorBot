CREATE INDEX operations_source_event_capacity_idx
  ON operations (organization_id, project_id, created_at)
  WHERE operation_type = 'source.event.evaluate' AND status NOT IN ('DONE', 'FAILED');
