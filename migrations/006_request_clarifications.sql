ALTER TABLE monitor_requests
  ADD COLUMN clarifications jsonb NOT NULL DEFAULT '[]'::jsonb
  CHECK (jsonb_typeof(clarifications) = 'array');
