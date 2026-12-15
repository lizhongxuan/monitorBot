-- PA-05: server-managed sub-Bots (kept apart from the user's own Bots in
-- monitor_native_bots), the main Bot's planning exchanges, and independent
-- acceptance of task results. Number 024 is reserved for PA-02.

-- One logical sub-Bot per member and capability. Its configuration lives in
-- versions; active_version is what new tasks get. At most one live row per
-- capability, so concurrent first tasks create it once.
CREATE TABLE monitor_managed_bots (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  capability text NOT NULL CHECK (capability ~ '^[a-z0-9][a-z0-9-]{1,39}$'),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  duty text NOT NULL CHECK (char_length(duty) BETWEEN 1 AND 200),
  -- CREATING/TRIAL: version 1 is being created or trial-run; no task is sent.
  -- ACTIVE: active_version passed its trial. TRIAL_FAILED/FAILED: never usable.
  -- RECLAIMED: idle, upstream Bots deleted.
  status text NOT NULL CHECK (status IN ('CREATING','TRIAL','ACTIVE','TRIAL_FAILED','FAILED','RECLAIMED')),
  active_version integer,
  idle_reclaim_minutes integer NOT NULL CHECK (idle_reclaim_minutes BETWEEN 5 AND 10080),
  -- The task whose assignment drives creation and the trial; others wait.
  creator_task_id uuid,
  last_used_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (organization_id, project_id, user_id, id),
  FOREIGN KEY (organization_id, project_id, user_id)
    REFERENCES project_memberships(organization_id, project_id, user_id)
);
CREATE UNIQUE INDEX monitor_managed_bots_one_live ON monitor_managed_bots (organization_id, project_id, user_id, capability)
  WHERE status IN ('CREATING','TRIAL','ACTIVE');

-- Every configuration is a new version on its own upstream Bot, so a candidate
-- or a regression never changes the Bot that running tasks use. Rollback =
-- point active_version back at a kept version.
CREATE TABLE monitor_managed_bot_versions (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  managed_bot_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  upstream_bot_id text NOT NULL UNIQUE,
  parent_version integer,
  -- The validated sub-Bot spec (name, duty, instructions, capabilities, model,
  -- tools, folder, limits, trial) exactly as sent upstream; spec_hash detects drift.
  spec jsonb NOT NULL,
  spec_hash text NOT NULL,
  -- CANDIDATE: created, trial pending. ACTIVE: in use for new tasks.
  -- REJECTED: failed its trial or a regression sample; never used for tasks.
  -- RETIRED: replaced or rolled back from, still serving tasks already on it.
  -- RECLAIMED: upstream Bot deleted. UNKNOWN: creation result could not be read.
  status text NOT NULL CHECK (status IN ('CREATING','CANDIDATE','ACTIVE','REJECTED','RETIRED','RECLAIMED','UNKNOWN')),
  -- Trial and sample runs with their acceptance evidence.
  trial jsonb NOT NULL DEFAULT '[]',
  reason text,
  -- A temporary widening of tools ({tools, expiresAt}); revoked by the sweep.
  temporary_grant jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  promoted_at timestamptz,
  reclaimed_at timestamptz,
  PRIMARY KEY (managed_bot_id, version),
  FOREIGN KEY (organization_id, project_id, user_id, managed_bot_id)
    REFERENCES monitor_managed_bots(organization_id, project_id, user_id, id) ON DELETE CASCADE
);
ALTER TABLE monitor_managed_bots ADD FOREIGN KEY (id, active_version)
  REFERENCES monitor_managed_bot_versions(managed_bot_id, version) DEFERRABLE INITIALLY DEFERRED;

-- Regression samples a candidate version must pass before promotion: the
-- trial, and every miss the verifier caught (with the checks that caught it).
CREATE TABLE monitor_managed_bot_samples (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  managed_bot_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('normal','miss')),
  prompt text NOT NULL,
  checks jsonb NOT NULL,
  source_task_id uuid,
  source_revision integer,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (managed_bot_id, source_task_id, source_revision),
  FOREIGN KEY (organization_id, project_id, user_id, managed_bot_id)
    REFERENCES monitor_managed_bots(organization_id, project_id, user_id, id) ON DELETE CASCADE
);

-- One row per run on a managed Bot: trial, regression sample or task attempt.
CREATE TABLE monitor_managed_bot_runs (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  managed_bot_id uuid NOT NULL,
  version integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('trial','sample','task')),
  sample_id uuid,
  task_id uuid,
  task_revision integer,
  attempt integer,
  send_id text NOT NULL UNIQUE,
  thread_id text,
  native_run jsonb,
  workspace_path text,
  status text NOT NULL CHECK (status IN ('SENDING','RUNNING','PASSED','FAILED','UNKNOWN')),
  rework integer NOT NULL DEFAULT 0,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  duration_ms bigint,
  input_tokens bigint,
  output_tokens bigint,
  evidence jsonb,
  FOREIGN KEY (managed_bot_id, version) REFERENCES monitor_managed_bot_versions(managed_bot_id, version) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, project_id, user_id, managed_bot_id)
    REFERENCES monitor_managed_bots(organization_id, project_id, user_id, id) ON DELETE CASCADE
);
CREATE INDEX monitor_managed_bot_runs_task ON monitor_managed_bot_runs (task_id, task_revision, attempt) WHERE task_id IS NOT NULL;

-- The main Bot's planning exchanges: assigning a task revision (capability,
-- sub-Bot spec, acceptance checks) or improving after a failed acceptance.
CREATE TABLE monitor_task_plans (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  task_id uuid NOT NULL,
  task_revision integer NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('assign','improve')),
  -- improve: the acceptance attempt it answers; assign: 0.
  round integer NOT NULL DEFAULT 0,
  seq integer NOT NULL DEFAULT 1 CHECK (seq BETWEEN 1 AND 3),
  send_id text NOT NULL UNIQUE,
  thread_id text,
  native_run jsonb,
  status text NOT NULL CHECK (status IN ('SENDING','SENT','DONE','INVALID','FAILED')),
  output jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (task_id, task_revision, purpose, round, seq),
  FOREIGN KEY (organization_id, project_id, user_id, task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE
);

-- Acceptance checks are fixed per revision when it is planned. Rework never
-- lowers them: the row cannot be updated, only a new revision gets new checks.
CREATE TABLE monitor_task_acceptance_criteria (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  task_id uuid NOT NULL,
  task_revision integer NOT NULL,
  checks jsonb NOT NULL CHECK (jsonb_typeof(checks) = 'array' AND jsonb_array_length(checks) BETWEEN 1 AND 16),
  rework_budget integer NOT NULL CHECK (rework_budget BETWEEN 0 AND 5),
  -- Extra rework rounds the owner approved after the budget ran out.
  rework_granted integer NOT NULL DEFAULT 0 CHECK (rework_granted BETWEEN 0 AND 10),
  workspace_path text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (task_id, task_revision),
  FOREIGN KEY (organization_id, project_id, user_id, task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE
);
CREATE FUNCTION monitor_acceptance_criteria_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.checks IS DISTINCT FROM OLD.checks OR NEW.rework_budget IS DISTINCT FROM OLD.rework_budget
     OR NEW.workspace_path IS DISTINCT FROM OLD.workspace_path OR NEW.task_revision IS DISTINCT FROM OLD.task_revision THEN
    RAISE EXCEPTION 'acceptance criteria of a revision are frozen';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER monitor_acceptance_criteria_frozen BEFORE UPDATE ON monitor_task_acceptance_criteria
  FOR EACH ROW EXECUTE FUNCTION monitor_acceptance_criteria_frozen();

-- One verdict per (revision, attempt), written by the server's verifier from
-- workspace artifacts, never from the sub-Bot's own report.
CREATE TABLE monitor_task_acceptance_results (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  task_id uuid NOT NULL,
  task_revision integer NOT NULL,
  attempt integer NOT NULL,
  managed_bot_id uuid,
  managed_version integer,
  verdict text NOT NULL CHECK (verdict IN ('PASSED','FAILED')),
  checks jsonb NOT NULL,
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (task_id, task_revision, attempt),
  FOREIGN KEY (task_id, task_revision) REFERENCES monitor_task_acceptance_criteria(task_id, task_revision) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, project_id, user_id, task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE
);

-- The version a task's current attempt runs on (managed_bot_id already exists
-- on monitor_tasks as text; it holds the managed Bot's uuid).
ALTER TABLE monitor_tasks ADD COLUMN managed_version integer;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['monitor_managed_bots','monitor_managed_bot_versions','monitor_managed_bot_samples',
                           'monitor_managed_bot_runs','monitor_task_plans','monitor_task_acceptance_criteria',
                           'monitor_task_acceptance_results'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (' ||
      'organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND ' ||
      'project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid AND ' ||
      'user_id = current_setting(''app.user'', true))', t || '_owner', t);
  END LOOP;
END $$;
