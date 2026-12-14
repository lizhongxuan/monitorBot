CREATE TABLE monitor_request_messages (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  request_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('USER', 'ASSISTANT', 'SYSTEM')),
  content text NOT NULL CHECK (length(btrim(content)) > 0),
  created_by text,
  request_version integer NOT NULL CHECK (request_version > 0),
  operation_id uuid,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, request_id)
    REFERENCES monitor_requests(organization_id, project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, project_id, operation_id)
    REFERENCES operations(organization_id, project_id, id)
);

CREATE INDEX monitor_request_messages_recent_idx
  ON monitor_request_messages (organization_id, project_id, request_id, created_at, id);
CREATE UNIQUE INDEX monitor_request_messages_operation_assistant_idx
  ON monitor_request_messages (organization_id, project_id, operation_id)
  WHERE role = 'ASSISTANT' AND operation_id IS NOT NULL;
CREATE UNIQUE INDEX monitor_request_messages_operation_status_idx
  ON monitor_request_messages (organization_id, project_id, operation_id)
  WHERE role = 'SYSTEM' AND operation_id IS NOT NULL;

ALTER TABLE monitor_request_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_request_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY app_tenant_scope ON monitor_request_messages
  USING (
    organization_id = NULLIF(current_setting('app.org', true), '')::uuid
    AND project_id = NULLIF(current_setting('app.project', true), '')::uuid
  )
  WITH CHECK (
    organization_id = NULLIF(current_setting('app.org', true), '')::uuid
    AND project_id = NULLIF(current_setting('app.project', true), '')::uuid
  );

INSERT INTO monitor_request_messages
  (id, organization_id, project_id, request_id, role, content, created_by, request_version, created_at)
SELECT gen_random_uuid(), request.organization_id, request.project_id, request.id, 'USER',
       COALESCE(NULLIF(request.clarifications -> 0 ->> 'previousDescription', ''), request.description),
       request.submitted_by, 1, request.created_at
  FROM monitor_requests AS request
 WHERE length(btrim(COALESCE(NULLIF(request.clarifications -> 0 ->> 'previousDescription', ''), request.description))) > 0;

INSERT INTO monitor_request_messages
  (id, organization_id, project_id, request_id, role, content, created_by, request_version, created_at)
SELECT gen_random_uuid(), request.organization_id, request.project_id, request.id, 'USER',
       clarification.item ->> 'answer', clarification.item ->> 'submittedBy',
       LEAST(request.version, GREATEST(1, request.version - jsonb_array_length(request.clarifications) + clarification.ordinality::integer)),
       COALESCE(NULLIF(clarification.item ->> 'submittedAt', '')::timestamptz, request.updated_at)
  FROM monitor_requests AS request
  CROSS JOIN LATERAL jsonb_array_elements(request.clarifications) WITH ORDINALITY AS clarification(item, ordinality)
 WHERE jsonb_typeof(request.clarifications) = 'array'
   AND jsonb_typeof(clarification.item) = 'object'
   AND length(btrim(COALESCE(clarification.item ->> 'answer', ''))) > 0;
