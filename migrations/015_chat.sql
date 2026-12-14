-- General conversations belong to one member and have no FK to monitoring requests.
CREATE TABLE monitor_chats (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  title text NOT NULL,
  bot_id text,
  thread_id text,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (organization_id, project_id, user_id, id),
  UNIQUE (bot_id, thread_id),
  FOREIGN KEY (organization_id, project_id, user_id)
    REFERENCES project_memberships(organization_id, project_id, user_id)
);
CREATE INDEX monitor_chats_recent ON monitor_chats
  (organization_id, project_id, user_id, updated_at DESC, id DESC);

-- A turn reserves its request ID before any external I/O. Polling updates only that turn.
CREATE TABLE monitor_chat_turns (
  id uuid PRIMARY KEY,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  chat_id uuid NOT NULL,
  request_id text NOT NULL,
  request_digest text NOT NULL,
  message text NOT NULL,
  answer text,
  refs jsonb NOT NULL DEFAULT '[]',
  status text NOT NULL CHECK (status IN ('READY','SUBMITTING','WORKING','WAITING_APPROVAL','SUBMIT_UNKNOWN','FAILED')),
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (organization_id, project_id, user_id, request_id),
  FOREIGN KEY (organization_id, project_id, user_id, chat_id)
    REFERENCES monitor_chats(organization_id, project_id, user_id, id) ON DELETE CASCADE
);
CREATE INDEX monitor_chat_turns_recent ON monitor_chat_turns (chat_id, seq DESC);
ALTER TABLE monitor_chats ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_chats FORCE ROW LEVEL SECURITY;
ALTER TABLE monitor_chat_turns ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_chat_turns FORCE ROW LEVEL SECURITY;
CREATE POLICY chat_owner ON monitor_chats USING (
  organization_id = NULLIF(current_setting('app.org', true), '')::uuid
  AND project_id = NULLIF(current_setting('app.project', true), '')::uuid
  AND user_id = current_setting('app.user', true)
);
CREATE POLICY chat_turn_owner ON monitor_chat_turns USING (
  organization_id = NULLIF(current_setting('app.org', true), '')::uuid
  AND project_id = NULLIF(current_setting('app.project', true), '')::uuid
  AND user_id = current_setting('app.user', true)
);
