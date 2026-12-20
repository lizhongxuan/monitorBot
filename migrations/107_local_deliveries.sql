-- Each case begins with a single immutable set of member-owned chat attachments.
CREATE TABLE monitor_local_cases (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, user_id text NOT NULL,
  chat_id uuid NOT NULL, id uuid NOT NULL REFERENCES monitor_chat_turns(id) ON DELETE CASCADE,
  inputs uuid[] NOT NULL CHECK (cardinality(inputs) BETWEEN 2 AND 8),
  headers jsonb NOT NULL, basis uuid[], generation integer NOT NULL DEFAULT 0,
  revision integer NOT NULL DEFAULT 0 CHECK (revision>=0),
  plan jsonb, snapshot jsonb, signature text, received_signature text,
  state text NOT NULL DEFAULT 'new' CHECK (state IN ('new','done','pending','active','stopped','declined','expired')),
  directory jsonb, next_at timestamptz, until_at timestamptz, due_at timestamptz,
  checked_at timestamptz, reminded_at timestamptz, problem text,
  PRIMARY KEY (organization_id,project_id,user_id,id),
  FOREIGN KEY (organization_id,project_id,user_id,chat_id) REFERENCES monitor_chats(organization_id,project_id,user_id,id) ON DELETE CASCADE,
  CHECK (state<>'active' OR (directory IS NOT NULL AND next_at IS NOT NULL AND until_at IS NOT NULL))
);
CREATE INDEX monitor_local_due ON monitor_local_cases(organization_id,project_id,user_id,next_at) WHERE state IN ('active','pending');

-- A user-requested result attaches to the real reply. An automatic result or notice has its own publication time.
CREATE TABLE monitor_local_events (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, user_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(), case_id uuid NOT NULL, turn_id uuid REFERENCES monitor_chat_turns(id) ON DELETE CASCADE,
  file_id uuid, revision integer NOT NULL, kind text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(), slot_at timestamptz,
  notice text, evidence jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY (organization_id,project_id,user_id,id),
  FOREIGN KEY (organization_id,project_id,user_id,case_id) REFERENCES monitor_local_cases ON DELETE CASCADE,
  FOREIGN KEY (organization_id,project_id,user_id,file_id) REFERENCES monitor_chat_files,
  UNIQUE (organization_id,project_id,user_id,case_id,slot_at),
  UNIQUE (organization_id,project_id,user_id,turn_id)
);
CREATE INDEX monitor_local_event_file ON monitor_local_events(organization_id,project_id,user_id,file_id) WHERE file_id IS NOT NULL;
CREATE UNIQUE INDEX monitor_local_version ON monitor_local_events(organization_id,project_id,user_id,case_id,revision) WHERE file_id IS NOT NULL;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['monitor_local_cases','monitor_local_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY owner ON %I USING (
      organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND
      project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid AND
      user_id = current_setting(''app.user'', true))',t);
  END LOOP;
END $$;
