-- Wording is independent of the immutable action, its digest and the owner's decision.
-- Native polling replaces native_run, so store the display on the individual confirmation.
ALTER TABLE monitor_confirmations ADD COLUMN presentation jsonb
  CHECK (presentation IS NULL OR (jsonb_typeof(presentation)='object' AND octet_length(presentation::text)<=4096));

ALTER TABLE monitor_task_plans DROP CONSTRAINT monitor_task_plans_purpose_check;
ALTER TABLE monitor_task_plans ADD CONSTRAINT monitor_task_plans_purpose_check
  CHECK (purpose IN ('assign','improve','answer','plain','title','card'));
