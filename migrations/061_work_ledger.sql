-- PA-21 work ledger (plan v2 + dev-plan review). New tables and columns only.
-- A goal groups one hand-over; every task belongs to exactly one goal (a task
-- accepted on its own is a one-item goal whose id is the task id). Events and
-- pending wakes are written only by the trigger below, in the same transaction
-- as the task change: application code never inserts them (plan v2 R4).

CREATE TABLE monitor_work_goals (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  -- The session the hand-over was said in; NULL for patrol repairs and when the chat is gone.
  chat_id uuid,
  request_id text NOT NULL CHECK (char_length(request_id) BETWEEN 1 AND 240),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
  -- A round ends when every item has a result; changing an item afterwards opens the next one.
  round integer NOT NULL DEFAULT 1 CHECK (round > 0),
  reported_round integer NOT NULL DEFAULT 0 CHECK (reported_round >= 0),
  state text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN', 'REPORTED', 'STOPPED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (organization_id, project_id, user_id, request_id),
  UNIQUE (organization_id, project_id, user_id, id),
  FOREIGN KEY (organization_id, project_id, user_id)
    REFERENCES project_memberships(organization_id, project_id, user_id),
  FOREIGN KEY (organization_id, project_id, user_id, chat_id)
    REFERENCES monitor_chats(organization_id, project_id, user_id, id) ON DELETE SET NULL (chat_id)
);

-- Backfill: one goal per existing task, before any trigger exists (so no
-- event or wake is made for history) and with the touch trigger off (so no
-- task looks changed: updated_at, change_xid and result reminders stay as they were).
ALTER TABLE monitor_tasks ADD COLUMN goal_id uuid;
ALTER TABLE monitor_tasks NO FORCE ROW LEVEL SECURITY;
ALTER TABLE monitor_tasks DISABLE TRIGGER monitor_tasks_touch;
INSERT INTO monitor_work_goals (id, organization_id, project_id, user_id, chat_id, request_id, title, state, reported_round, created_at, updated_at)
  SELECT t.id, t.organization_id, t.project_id, t.user_id, t.parent_chat_id, 'task:' || t.id::text,
         coalesce(nullif(left(btrim(t.title), 200), ''), '任务'),
         CASE WHEN t.status IN ('DONE', 'FAILED') THEN 'REPORTED' ELSE 'OPEN' END,
         CASE WHEN t.status IN ('DONE', 'FAILED') THEN 1 ELSE 0 END, t.created_at, t.created_at
    FROM monitor_tasks t;
UPDATE monitor_tasks SET goal_id = id;
ALTER TABLE monitor_tasks ENABLE TRIGGER monitor_tasks_touch;
ALTER TABLE monitor_tasks FORCE ROW LEVEL SECURITY;
ALTER TABLE monitor_tasks
  ALTER COLUMN goal_id SET NOT NULL,
  ADD CONSTRAINT monitor_tasks_goal_fk FOREIGN KEY (organization_id, project_id, user_id, goal_id)
    REFERENCES monitor_work_goals(organization_id, project_id, user_id, id) ON DELETE RESTRICT;
CREATE INDEX monitor_tasks_goal ON monitor_tasks (organization_id, project_id, user_id, goal_id);

-- What a sub-Bot said about one attempt (L2). Data only: it never changes the
-- verdict, only which way a failed check goes (plan v2 R2). Written once, in
-- the transaction whose write-back succeeded (R10).
CREATE TABLE monitor_task_reports (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  task_id uuid NOT NULL,
  task_revision integer NOT NULL CHECK (task_revision > 0),
  attempt integer NOT NULL CHECK (attempt >= 0),
  -- question: the sub-Bot has no ask tool (kiro) and asks the owner through the block instead.
  status text NOT NULL CHECK (status IN ('done', 'blocked', 'question', 'none')),
  source text NOT NULL CHECK (source IN ('block', 'missing', 'invalid')),
  -- blocked: why it cannot go on; question: the question. why_clipped = characters cut off.
  why text NOT NULL DEFAULT '' CHECK (char_length(why) <= 300),
  why_clipped integer NOT NULL DEFAULT 0 CHECK (why_clipped >= 0),
  options jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(options) = 'array' AND jsonb_array_length(options) <= 12),
  summary text NOT NULL DEFAULT '' CHECK (char_length(summary) <= 500),
  clipped integer NOT NULL DEFAULT 0 CHECK (clipped >= 0),
  artifacts jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(artifacts) = 'object'),
  notes text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (task_id, task_revision, attempt),
  FOREIGN KEY (organization_id, project_id, user_id, task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE
);

-- Task history, one row per change of status, acceptance, revision or attempt.
-- id is only a key: incremental readers use xid (as reminders do), never id.
CREATE TABLE monitor_task_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  goal_id uuid NOT NULL,
  task_id uuid NOT NULL,
  xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  revision integer NOT NULL,
  attempt integer NOT NULL,
  from_status text,
  to_status text NOT NULL,
  acceptance text NOT NULL,
  actor text NOT NULL DEFAULT 'server' CHECK (actor IN ('server', 'moni', 'person')),
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (organization_id, project_id, user_id, task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE
);
CREATE INDEX monitor_task_events_goal ON monitor_task_events (organization_id, project_id, user_id, goal_id, xid);

-- At most one pending wake per goal. The settle sweep deletes it in the same
-- transaction that settles the goal, so a crash leaves it for the next sweep.
CREATE TABLE monitor_goal_wakes (
  goal_id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  due_at timestamptz NOT NULL,
  causes text[] NOT NULL DEFAULT '{}',
  FOREIGN KEY (organization_id, project_id, user_id, goal_id)
    REFERENCES monitor_work_goals(organization_id, project_id, user_id, id) ON DELETE CASCADE
);
CREATE INDEX monitor_goal_wakes_due ON monitor_goal_wakes (organization_id, project_id, due_at);

-- Runs inside the task's own transaction: a rollback removes the event and the wake with it.
-- A burst of changes waits at most 10 seconds (due_at only moves earlier).
CREATE FUNCTION monitor_tasks_ledger() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO monitor_task_events (organization_id, project_id, user_id, goal_id, task_id,
      revision, attempt, from_status, to_status, acceptance, actor)
    VALUES (NEW.organization_id, NEW.project_id, NEW.user_id, NEW.goal_id, NEW.id, NEW.revision, NEW.attempt,
      CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status, NEW.acceptance,
      CASE WHEN current_setting('app.actor', true) IN ('moni', 'person') THEN current_setting('app.actor', true) ELSE 'server' END);
  INSERT INTO monitor_goal_wakes (goal_id, organization_id, project_id, user_id, due_at, causes)
    VALUES (NEW.goal_id, NEW.organization_id, NEW.project_id, NEW.user_id, clock_timestamp() + interval '10 seconds', ARRAY[NEW.status])
    ON CONFLICT (goal_id) DO UPDATE SET due_at = least(monitor_goal_wakes.due_at, EXCLUDED.due_at),
      causes = (SELECT array_agg(DISTINCT c ORDER BY c) FROM unnest(monitor_goal_wakes.causes || EXCLUDED.causes) AS c);
  RETURN NULL;
END $$;
CREATE TRIGGER monitor_tasks_ledger_ins AFTER INSERT ON monitor_tasks
  FOR EACH ROW EXECUTE FUNCTION monitor_tasks_ledger();
CREATE TRIGGER monitor_tasks_ledger_upd AFTER UPDATE ON monitor_tasks
  FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.acceptance IS DISTINCT FROM NEW.acceptance
    OR OLD.revision IS DISTINCT FROM NEW.revision OR OLD.attempt IS DISTINCT FROM NEW.attempt)
  EXECUTE FUNCTION monitor_tasks_ledger();

-- L3: a goal of two or more items reports once per round in one RESULT reminder
-- that names the goal instead of a single task. STALE: a running task with no
-- progress for 30 minutes, once per attempt (never wakes a model).
ALTER TABLE monitor_reminders ADD COLUMN goal_id uuid;
DO $$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
   WHERE conrelid = 'monitor_reminders'::regclass AND contype = 'c'
     AND (pg_get_constraintdef(oid) LIKE '%task_revision IS NOT NULL%' OR pg_get_constraintdef(oid) LIKE '%notification_id IS NOT NULL%'
       OR pg_get_constraintdef(oid) LIKE '%''RECOVERY''%') LOOP
    EXECUTE format('ALTER TABLE monitor_reminders DROP CONSTRAINT %I', c);
  END LOOP;
  IF (SELECT count(*) FROM pg_constraint WHERE conrelid = 'monitor_reminders'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%kind%') > 0 THEN RAISE EXCEPTION 'monitor_reminders kind checks not all found'; END IF;
END $$;
ALTER TABLE monitor_reminders
  ADD CONSTRAINT monitor_reminders_kind CHECK (kind IN ('ALERT', 'RECOVERY', 'RESULT', 'STALE')),
  ADD CONSTRAINT monitor_reminders_notice CHECK (kind IN ('RESULT', 'STALE') OR notification_id IS NOT NULL),
  ADD CONSTRAINT monitor_reminders_stale_target CHECK (kind <> 'STALE' OR (task_id IS NOT NULL AND task_revision IS NOT NULL)),
  ADD CONSTRAINT monitor_reminders_result_target CHECK (kind <> 'RESULT'
    OR (task_id IS NOT NULL AND task_revision IS NOT NULL AND goal_id IS NULL)
    OR (goal_id IS NOT NULL AND task_id IS NULL AND task_revision IS NULL)),
  ADD CONSTRAINT monitor_reminders_goal_fk FOREIGN KEY (organization_id, project_id, user_id, goal_id)
    REFERENCES monitor_work_goals(organization_id, project_id, user_id, id) ON DELETE CASCADE;

-- Goals, reports and events belong to one member. Pending wakes are read
-- across members by the worker's project-scoped sweep, as patrol is.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['monitor_work_goals', 'monitor_task_reports', 'monitor_task_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (' ||
      'organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND ' ||
      'project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid AND ' ||
      'user_id = current_setting(''app.user'', true))', t || '_owner', t);
  END LOOP;
END $$;
ALTER TABLE monitor_goal_wakes ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_goal_wakes FORCE ROW LEVEL SECURITY;
CREATE POLICY app_tenant_scope ON monitor_goal_wakes USING (
  organization_id = NULLIF(current_setting('app.org', true), '')::uuid AND
  project_id = NULLIF(current_setting('app.project', true), '')::uuid
) WITH CHECK (
  organization_id = NULLIF(current_setting('app.org', true), '')::uuid AND
  project_id = NULLIF(current_setting('app.project', true), '')::uuid);
