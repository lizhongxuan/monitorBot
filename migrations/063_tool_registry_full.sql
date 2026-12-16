-- Tool registry, full line (review P1-e/f/g/h, P1-j). 062 is released and frozen; everything new is here.

-- Per-task authorization (review P0-B: the executor gives a tool call no task identity). A sub-Bot calls its own
-- gateway with its version's Bot token and passes the attempt's task key as an argument; the key is a row here
-- with kind 'task', bound to one task revision and attempt, and is checked against the task on every call.
-- roles: the roles of the member the token acts for (a tool reuses the member's own HTTP routes with exactly these).
ALTER TABLE monitor_tool_tokens ADD COLUMN kind text NOT NULL DEFAULT 'bot' CHECK (kind IN ('bot', 'task'));
ALTER TABLE monitor_tool_tokens ADD COLUMN attempt integer;
ALTER TABLE monitor_tool_tokens ADD COLUMN roles text[];
-- Audit P1-3: set once the executor's entry was saved with this token; cleared when the gateway sees a call with an
-- older token of the same Bot (the entry and the database disagree), so the next send registers it again.
ALTER TABLE monitor_tool_tokens ADD COLUMN registered_at timestamptz;

-- The ledger, final form. STARTED is written and committed before a tool with an outside effect runs (P1-g);
-- a STARTED row whose process is gone becomes UNKNOWN (outside effect) or FAILED/INTERRUPTED (database-only
-- work, which rolled back with its transaction), and is never replayed. NEEDS_APPROVAL: an ALWAYS_CONFIRM call
-- waiting for the owner's own card (confirmation_id). via: the name the Bot used (moni_call) when it differs
-- from tool, the tool that really ran (P1-e). dedupe_key: server-computed, member-scoped through RLS, used only
-- inside a 10-minute window and only against the caller's latest write (P1-f).
ALTER TABLE monitor_tool_calls DROP CONSTRAINT monitor_tool_calls_outcome_check;
ALTER TABLE monitor_tool_calls ADD CONSTRAINT monitor_tool_calls_outcome_check
  CHECK (outcome IN ('STARTED', 'OK', 'FAILED', 'DENIED', 'UNKNOWN', 'NEEDS_APPROVAL'));
ALTER TABLE monitor_tool_calls ADD COLUMN via text;
ALTER TABLE monitor_tool_calls ADD COLUMN task_revision integer;
ALTER TABLE monitor_tool_calls ADD COLUMN attempt integer;
ALTER TABLE monitor_tool_calls ADD COLUMN risk text;
ALTER TABLE monitor_tool_calls ADD COLUMN effect text;
ALTER TABLE monitor_tool_calls ADD COLUMN args_sha256 text;
ALTER TABLE monitor_tool_calls ADD COLUMN dedupe_key text;
ALTER TABLE monitor_tool_calls ADD COLUMN runner text;
ALTER TABLE monitor_tool_calls ADD COLUMN result text;
ALTER TABLE monitor_tool_calls ADD COLUMN confirmation_id uuid;
ALTER TABLE monitor_tool_calls ADD COLUMN approval_task_id uuid;
ALTER TABLE monitor_tool_calls ADD COLUMN finished_at timestamptz;
CREATE INDEX monitor_tool_calls_caller ON monitor_tool_calls (organization_id, project_id, user_id, bot_id, task_id, at DESC);
CREATE INDEX monitor_tool_calls_dedupe ON monitor_tool_calls (organization_id, project_id, user_id, dedupe_key, at DESC) WHERE dedupe_key IS NOT NULL;
CREATE INDEX monitor_tool_calls_open ON monitor_tool_calls (organization_id, project_id, user_id, outcome) WHERE outcome IN ('STARTED', 'NEEDS_APPROVAL');

-- ledger_append is a mechanism, not a tool: rows are only inserted; an open row (STARTED, NEEDS_APPROVAL) may be
-- closed once, nothing else changes, nothing is deleted.
-- Audit P2-6: deleting a token no longer deletes its ledger rows; rows go only by retention (older than 90 days).
ALTER TABLE monitor_tool_calls DROP CONSTRAINT monitor_tool_calls_token_id_fkey;
ALTER TABLE monitor_tool_calls ADD CONSTRAINT monitor_tool_calls_token_id_fkey FOREIGN KEY (token_id) REFERENCES monitor_tool_tokens(id);
CREATE FUNCTION monitor_tool_calls_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.at < clock_timestamp() - interval '90 days' AND OLD.outcome NOT IN ('STARTED', 'NEEDS_APPROVAL') THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'monitor_tool_calls is append-only';
  END IF;
  IF OLD.outcome NOT IN ('STARTED', 'NEEDS_APPROVAL') OR NEW.id <> OLD.id OR NEW.tool <> OLD.tool OR NEW.args <> OLD.args
     OR NEW.bot_id <> OLD.bot_id OR NEW.token_id <> OLD.token_id OR NEW.at <> OLD.at
     OR NEW.task_id IS DISTINCT FROM OLD.task_id OR NEW.dedupe_key IS DISTINCT FROM OLD.dedupe_key THEN
    RAISE EXCEPTION 'monitor_tool_calls: only an open call may be closed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER monitor_tool_calls_append_only BEFORE UPDATE OR DELETE ON monitor_tool_calls
  FOR EACH ROW EXECUTE FUNCTION monitor_tool_calls_append_only();

-- moni_find: a metric, not the ledger (searches have no effect). called is filled in when a returned tool is then run.
CREATE TABLE monitor_tool_searches (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  bot_id text NOT NULL,
  role text NOT NULL,
  query text NOT NULL,
  returned text[] NOT NULL,
  called text,
  miss boolean NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (organization_id, project_id, user_id) REFERENCES project_memberships(organization_id, project_id, user_id)
);
CREATE INDEX monitor_tool_searches_member ON monitor_tool_searches (organization_id, project_id, user_id, bot_id, at DESC);

-- improvement_record_write: lessons for a capability (the sub-Bots doing one kind of work), each from a real task.
-- The same lesson again counts up instead of adding a row; a lesson is marked invalid, never deleted.
CREATE TABLE monitor_improvement_records (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  capability text NOT NULL CHECK (capability ~ '^[a-z0-9][a-z0-9-]{1,39}$'),
  lesson text NOT NULL CHECK (char_length(lesson) BETWEEN 4 AND 500),
  lesson_digest text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
  source_task_id uuid NOT NULL,
  hits integer NOT NULL DEFAULT 1 CHECK (hits > 0),
  invalidated_at timestamptz,
  invalid_reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (organization_id, project_id, user_id, capability, lesson_digest),
  FOREIGN KEY (organization_id, project_id, user_id, source_task_id) REFERENCES monitor_tasks(organization_id, project_id, user_id, id)
);

-- asset_archive: an asset (rule, collector, sub-Bot) marked stale or archived; archived assets are left out of
-- asset_search unless asked for, and come back with restore. Archiving never deletes the asset.
CREATE TABLE monitor_asset_states (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  asset_type text NOT NULL CHECK (asset_type IN ('rule', 'collector', 'bot')),
  asset_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('active', 'stale', 'archived')),
  reason text NOT NULL DEFAULT '',
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id, asset_type, asset_id),
  FOREIGN KEY (organization_id, project_id, user_id) REFERENCES project_memberships(organization_id, project_id, user_id)
);

-- api_call: the endpoints a sub-Bot may call, registered by the owner in the browser (never by a Bot).
-- GET only; params lists the query parameters a call may set; at most per_minute calls a minute.
CREATE TABLE monitor_tool_endpoints (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  name text NOT NULL CHECK (name ~ '^[a-z][a-z0-9_-]{1,39}$'),
  url text NOT NULL CHECK (url ~ '^https?://' AND char_length(url) <= 500),
  params text[] NOT NULL DEFAULT '{}',
  per_minute integer NOT NULL DEFAULT 10 CHECK (per_minute BETWEEN 1 AND 60),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  FOREIGN KEY (organization_id, project_id, user_id) REFERENCES project_memberships(organization_id, project_id, user_id)
);
CREATE UNIQUE INDEX monitor_tool_endpoints_name ON monitor_tool_endpoints (organization_id, project_id, user_id, name) WHERE revoked_at IS NULL;

-- Review P1-j: the owner's preferences reach the main Bot once after they change (not after every message, not in
-- its soul). A turn records the digest of the preferences it carried; the next turn compares with the last one.
ALTER TABLE monitor_chat_turns ADD COLUMN preferences_digest text;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['monitor_tool_searches', 'monitor_improvement_records', 'monitor_asset_states', 'monitor_tool_endpoints'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (' ||
      'organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND ' ||
      'project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid AND ' ||
      'user_id = current_setting(''app.user'', true))', t || '_owner', t);
  END LOOP;
END $$;
