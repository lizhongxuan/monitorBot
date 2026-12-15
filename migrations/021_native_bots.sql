-- Only bindings explicitly granted to this workspace member may use native calls.
CREATE TABLE monitor_native_bots (
  origin text NOT NULL, bot_id text NOT NULL, profile jsonb NOT NULL,
  organization_id uuid NOT NULL, project_id uuid NOT NULL, user_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (origin,bot_id),
  FOREIGN KEY (organization_id,project_id,user_id)
    REFERENCES project_memberships(organization_id,project_id,user_id)
);
ALTER TABLE monitor_native_bots ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_native_bots FORCE ROW LEVEL SECURITY;
CREATE POLICY native_bot_owner ON monitor_native_bots USING (
  organization_id = NULLIF(current_setting('app.org', true), '')::uuid
  AND project_id = NULLIF(current_setting('app.project', true), '')::uuid
  AND user_id = current_setting('app.user', true)
);
ALTER TABLE monitor_chat_turns ADD COLUMN native_run jsonb;
