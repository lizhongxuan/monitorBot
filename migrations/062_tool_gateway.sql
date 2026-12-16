-- Tool registry L2: the tool gateway's Bot tokens and the ledger of every call.
-- A token names one member and one Bot (review P0-B: the executor gives a tool
-- call no task identity). Only its sha256 is kept; the plain token sits in the
-- executor's MCP server entry, which is bound to that Bot.
CREATE TABLE monitor_tool_tokens (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  origin text NOT NULL,
  bot_id text NOT NULL,
  server text NOT NULL,
  role text NOT NULL CHECK (role IN ('main', 'sub')),
  -- A task's own token (next step: per-task authorization through a per-task server entry); NULL is the Bot's token.
  task_id uuid,
  task_revision integer,
  -- The tools this token may call, narrower than its role's; NULL is every tool of the role.
  tools text[],
  expires_at timestamptz,
  token_sha256 text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  revoke_reason text
);
CREATE UNIQUE INDEX monitor_tool_tokens_live ON monitor_tool_tokens
  (organization_id, project_id, user_id, origin, bot_id, (COALESCE(task_id::text, ''))) WHERE revoked_at IS NULL;

-- One row per tools/call, refused ones included. It is written in the same
-- transaction as the call's own work, so a change is never made without its row.
CREATE TABLE monitor_tool_calls (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  token_id uuid NOT NULL REFERENCES monitor_tool_tokens(id) ON DELETE CASCADE,
  bot_id text NOT NULL,
  role text NOT NULL,
  task_id uuid,
  tool text NOT NULL,
  args jsonb NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('OK', 'FAILED', 'DENIED')),
  error_code text,
  result_bytes integer NOT NULL,
  ms integer NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX monitor_tool_calls_member ON monitor_tool_calls (organization_id, project_id, user_id, at);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['monitor_tool_tokens', 'monitor_tool_calls'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (' ||
      'organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND ' ||
      'project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid AND ' ||
      'user_id = current_setting(''app.user'', true))', t || '_owner', t);
  END LOOP;
END $$;
