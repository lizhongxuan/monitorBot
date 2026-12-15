-- PA-01 / PA-02a: personal-assistant tasks, sessions, confirmations and the
-- main Bot's display name. Numbers 024 (PA-02) and 025 (PA-05) are reserved.

-- Sessions reuse monitor_chats. Every existing chat becomes a read-only sub
-- session; at most one main session per member. Pins (022) keep routing alerts.
ALTER TABLE monitor_chats
  ADD COLUMN kind text NOT NULL DEFAULT 'sub' CHECK (kind IN ('main', 'sub')),
  ADD COLUMN task_id uuid,
  ADD COLUMN owner_bot text,
  ADD COLUMN parent_chat_id uuid,
  ADD COLUMN created_at timestamptz;
-- The owner bypasses RLS only while it is not forced; keep the backfill and the
-- re-enable in this one migration transaction.
ALTER TABLE monitor_chats NO FORCE ROW LEVEL SECURITY;
UPDATE monitor_chats c SET created_at = coalesce(
  (SELECT min(t.created_at) FROM monitor_chat_turns t WHERE t.chat_id = c.id), c.updated_at);
ALTER TABLE monitor_chats FORCE ROW LEVEL SECURITY;
ALTER TABLE monitor_chats
  ALTER COLUMN created_at SET DEFAULT clock_timestamp(),
  ALTER COLUMN created_at SET NOT NULL,
  ADD CONSTRAINT monitor_chats_main_shape CHECK (kind = 'sub' OR (task_id IS NULL AND parent_chat_id IS NULL)),
  ADD FOREIGN KEY (organization_id, project_id, user_id, parent_chat_id)
    REFERENCES monitor_chats(organization_id, project_id, user_id, id);
CREATE UNIQUE INDEX monitor_chats_one_main ON monitor_chats (organization_id, project_id, user_id) WHERE kind = 'main';
CREATE INDEX monitor_chats_sub_recent ON monitor_chats
  (organization_id, project_id, user_id, updated_at DESC, id DESC) WHERE kind = 'sub';

-- The main Bot's name is local display data only; it never changes the upstream Bot.
CREATE TABLE monitor_assistant_profiles (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  -- NULL = the default name "moni".
  name text CHECK (char_length(name) BETWEEN 1 AND 32 AND name = btrim(name) AND name !~ '[[:cntrl:]]'),
  -- The member's main Bot (an upstream Bot id bound in monitor_native_bots).
  -- Chosen once, explicitly recorded, never re-derived from binding order.
  main_bot_id text,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id),
  FOREIGN KEY (organization_id, project_id, user_id)
    REFERENCES project_memberships(organization_id, project_id, user_id)
);

CREATE SEQUENCE monitor_task_receipt_seq;

-- Accepting a task never waits for an executor. change_xid lets readers fetch
-- changes since a snapshot without missing transactions that commit late.
CREATE TABLE monitor_tasks (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  receipt text NOT NULL UNIQUE DEFAULT 'T-' || lpad(nextval('monitor_task_receipt_seq')::text, 6, '0'),
  request_id text NOT NULL,
  request_digest text NOT NULL,
  title text NOT NULL,
  status text NOT NULL DEFAULT 'QUEUED' CHECK (status IN
    ('QUEUED','RUNNING','PAUSING','PAUSED','NEEDS_CONFIRM','CHECKING','DONE','FAILED','UNKNOWN')),
  acceptance text NOT NULL DEFAULT 'NONE' CHECK (acceptance IN ('NONE','PASSED','FAILED')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  -- Only the current holder may write results back; each take-over bumps holder_seq.
  holder text,
  holder_seq bigint NOT NULL DEFAULT 0,
  owner_kind text NOT NULL DEFAULT 'main' CHECK (owner_kind IN ('main','sub')),
  bot_id text,
  managed_bot_id text,
  thread_id text,
  native_run jsonb,
  chat_id uuid,
  parent_chat_id uuid,
  depends_on uuid[] NOT NULL DEFAULT '{}',
  workspace_path text,
  write_scope text[] NOT NULL DEFAULT '{}',
  summary text NOT NULL DEFAULT '',
  change_xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (organization_id, project_id, user_id, request_id),
  UNIQUE (organization_id, project_id, user_id, id),
  FOREIGN KEY (organization_id, project_id, user_id)
    REFERENCES project_memberships(organization_id, project_id, user_id),
  FOREIGN KEY (organization_id, project_id, user_id, chat_id)
    REFERENCES monitor_chats(organization_id, project_id, user_id, id),
  FOREIGN KEY (organization_id, project_id, user_id, parent_chat_id)
    REFERENCES monitor_chats(organization_id, project_id, user_id, id)
);
CREATE INDEX monitor_tasks_changes ON monitor_tasks (organization_id, project_id, user_id, change_xid);
CREATE INDEX monitor_tasks_recent ON monitor_tasks (organization_id, project_id, user_id, updated_at DESC, id DESC);

CREATE FUNCTION monitor_tasks_touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.change_xid := pg_current_xact_id();
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER monitor_tasks_touch BEFORE UPDATE ON monitor_tasks
  FOR EACH ROW EXECUTE FUNCTION monitor_tasks_touch();

ALTER TABLE monitor_chats ADD FOREIGN KEY (organization_id, project_id, user_id, task_id)
  REFERENCES monitor_tasks(organization_id, project_id, user_id, id) DEFERRABLE INITIALLY DEFERRED;
CREATE UNIQUE INDEX monitor_chats_one_per_task ON monitor_chats (task_id) WHERE task_id IS NOT NULL;

-- One row per requirement version. A new revision starts with acceptance NONE;
-- late results of an older revision are only appended to its own archive.
CREATE TABLE monitor_task_revisions (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  task_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  spec text NOT NULL,
  request_id text NOT NULL,
  acceptance text NOT NULL DEFAULT 'NONE' CHECK (acceptance IN ('NONE','PASSED','FAILED')),
  archived jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (task_id, revision),
  FOREIGN KEY (organization_id, project_id, user_id, task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE
);

CREATE TABLE monitor_task_commands (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  task_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('pause','resume','revise')),
  request_id text NOT NULL,
  request_digest text NOT NULL,
  expected_revision integer NOT NULL,
  -- SUPERSEDED: a later command took over before this one finished (e.g. a
  -- revise during PAUSING); it is final and never stays ACCEPTED.
  status text NOT NULL CHECK (status IN ('ACCEPTED','APPLIED','REJECTED','UNKNOWN','SUPERSEDED')),
  upstream_receipt jsonb,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  acked_at timestamptz,
  UNIQUE (organization_id, project_id, user_id, request_id),
  FOREIGN KEY (organization_id, project_id, user_id, task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE
);

-- PA-02a: a confirmation binds one action to one task revision and target and expires.
CREATE TABLE monitor_confirmations (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  task_id uuid NOT NULL,
  task_revision integer NOT NULL,
  action text NOT NULL,
  action_digest text NOT NULL,
  target_digest text NOT NULL,
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','APPROVED','DENIED','EXPIRED','REVOKED','CONSUMED')),
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  consumed_at timestamptz,
  -- The owner's answer ({behavior, message?}); used once, then CONSUMED.
  decision jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (organization_id, project_id, user_id, task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX monitor_confirmations_open ON monitor_confirmations (task_id, task_revision, action_digest, target_digest)
  WHERE state IN ('PENDING','APPROVED');

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['monitor_assistant_profiles','monitor_tasks','monitor_task_revisions',
                           'monitor_task_commands','monitor_confirmations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (' ||
      'organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND ' ||
      'project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid AND ' ||
      'user_id = current_setting(''app.user'', true))', t || '_owner', t);
  END LOOP;
END $$;
