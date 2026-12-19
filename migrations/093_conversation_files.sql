-- File bodies live only in local PostgreSQL. Deliveries stay in their existing workspaces.
CREATE TABLE monitor_chat_files (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, user_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(), request_id text NOT NULL,
  chat_id uuid, filename text NOT NULL, mime text NOT NULL, content bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id,project_id,user_id,id),
  UNIQUE (organization_id,project_id,user_id,request_id),
  FOREIGN KEY (organization_id,project_id,user_id,chat_id)
    REFERENCES monitor_chats(organization_id,project_id,user_id,id) ON DELETE CASCADE,
  CHECK (octet_length(content) BETWEEN 1 AND 8388608)
);
ALTER TABLE monitor_chat_turns ADD COLUMN attached_file_id uuid,
  ADD FOREIGN KEY (organization_id,project_id,user_id,attached_file_id)
    REFERENCES monitor_chat_files(organization_id,project_id,user_id,id);
CREATE INDEX monitor_chat_file_messages ON monitor_chat_turns
  (organization_id,project_id,user_id,attached_file_id,created_at DESC) WHERE attached_file_id IS NOT NULL;
CREATE TABLE monitor_file_labels (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, user_id text NOT NULL,
  group_id text NOT NULL, alias text NOT NULL DEFAULT '', starred boolean NOT NULL DEFAULT false,
  archived_at timestamptz, revision integer NOT NULL, last_request uuid NOT NULL,
  PRIMARY KEY (organization_id,project_id,user_id,group_id),
  CHECK (char_length(alias)<=60 AND revision>0)
);
ALTER TABLE monitor_chat_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_chat_files FORCE ROW LEVEL SECURITY;
CREATE POLICY monitor_chat_files_owner ON monitor_chat_files USING (
  organization_id=NULLIF(current_setting('app.org', true), '')::uuid AND
  project_id=NULLIF(current_setting('app.project', true), '')::uuid AND user_id=current_setting('app.user', true));
ALTER TABLE monitor_file_labels ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_file_labels FORCE ROW LEVEL SECURITY;
CREATE POLICY monitor_file_labels_owner ON monitor_file_labels USING (
  organization_id=NULLIF(current_setting('app.org', true), '')::uuid AND
  project_id=NULLIF(current_setting('app.project', true), '')::uuid AND user_id=current_setting('app.user', true));
