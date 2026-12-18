-- References are resolved from verified chat deliveries by the server. File
-- bytes remain local. Older revisions keep their original task directory.
ALTER TABLE monitor_task_revisions
  ADD COLUMN workspace_id uuid,
  ADD COLUMN file_inputs jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(file_inputs) = 'array' AND jsonb_array_length(file_inputs) <= 16);

CREATE INDEX monitor_task_deliveries ON monitor_task_revisions
  (organization_id,project_id,user_id,result_id) WHERE result_id IS NOT NULL;
