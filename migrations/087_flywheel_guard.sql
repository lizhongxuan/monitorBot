-- 数据飞轮第四版 8.3 第 2 步（隔离本次修复与长期记忆）和候选启用（P0-02、P0-03、P1-01、P1-02、P0-06、P0-07）。
-- 086 is a placeholder number: round 2 renumbers it after the other flywheel branches are merged.

-- ----- lessons (P0-02, P0-03, P1-02) -----

-- One lesson per capability and semantic check item. check_key is the stable item ("v1:row_selection.keep"), never a
-- display name, a path or an error string. A row without one (every row before 086, and moni's free-text notes) is kept
-- and shown on the sub-Bot page, but never goes into a brief on its own and is never retired by a count.
ALTER TABLE monitor_improvement_records ADD COLUMN check_key text CHECK (check_key IS NULL OR char_length(check_key) <= 120);
-- Who wrote it: the server from a committed failed acceptance, moni's tool, or a row from before 086.
ALTER TABLE monitor_improvement_records ADD COLUMN origin text NOT NULL DEFAULT 'legacy' CHECK (origin IN ('acceptance', 'tool', 'legacy'));
-- content_version: the text changed; state_version: 作废, 恢复, 退役 or 放回 (bumped by the trigger below, whatever path).
ALTER TABLE monitor_improvement_records ADD COLUMN content_version integer NOT NULL DEFAULT 1 CHECK (content_version > 0);
ALTER TABLE monitor_improvement_records ADD COLUMN state_version integer NOT NULL DEFAULT 1 CHECK (state_version > 0);
CREATE UNIQUE INDEX monitor_improvement_records_check ON monitor_improvement_records (organization_id, project_id, user_id, capability, check_key)
  WHERE check_key IS NOT NULL;

CREATE FUNCTION monitor_improvement_record_versions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.invalidated_at IS DISTINCT FROM OLD.invalidated_at OR NEW.retired_at IS DISTINCT FROM OLD.retired_at THEN
    NEW.state_version := OLD.state_version + 1;
  END IF;
  IF NEW.lesson IS DISTINCT FROM OLD.lesson THEN
    NEW.content_version := OLD.content_version + 1;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER monitor_improvement_record_versions BEFORE UPDATE ON monitor_improvement_records
  FOR EACH ROW EXECUTE FUNCTION monitor_improvement_record_versions();

-- The facts a lesson's count is made of. fact_key is unique per member and capability:
--   acc:<acceptance result id>:<check key>  a failed item of one committed acceptance, however many paths report it;
--   tool:<operation id>                     one moni tool call (improvement_record_write, task_reject).
-- The fact is inserted first (ON CONFLICT DO NOTHING); only an inserted fact counts, in the same transaction.
CREATE TABLE monitor_lesson_hits (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  record_id uuid NOT NULL REFERENCES monitor_improvement_records(id) ON DELETE CASCADE,
  capability text NOT NULL,
  fact_key text NOT NULL CHECK (char_length(fact_key) <= 300),
  source_kind text NOT NULL CHECK (source_kind IN ('acceptance', 'tool')),
  acceptance_result_id uuid REFERENCES monitor_task_acceptance_results(id) ON DELETE CASCADE,
  check_key text,
  task_id uuid NOT NULL,
  task_revision integer,
  attempt integer,
  -- The job or tool call that reported it first, and a digest of what it said (a later report of the same key that
  -- says something else is a conflict: audited, never written over).
  operation_id text CHECK (operation_id IS NULL OR char_length(operation_id) <= 200),
  content_digest text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (organization_id, project_id, user_id, capability, fact_key),
  CHECK (source_kind = 'tool' OR (acceptance_result_id IS NOT NULL AND check_key IS NOT NULL)),
  FOREIGN KEY (organization_id, project_id, user_id, task_id) REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE
);
CREATE INDEX monitor_lesson_hits_record ON monitor_lesson_hits (record_id, created_at);

-- ----- candidate versions (P0-06, P0-07) -----

-- Every change of a sub-Bot's active version counts up, whichever path makes it (promote, rollback, later ones).
ALTER TABLE monitor_managed_bots ADD COLUMN activation_epoch bigint NOT NULL DEFAULT 0 CHECK (activation_epoch >= 0);
CREATE FUNCTION monitor_managed_bot_epoch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.active_version IS DISTINCT FROM OLD.active_version THEN
    NEW.activation_epoch := OLD.activation_epoch + 1;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER monitor_managed_bot_epoch BEFORE UPDATE ON monitor_managed_bots
  FOR EACH ROW EXECUTE FUNCTION monitor_managed_bot_epoch();

-- What a version was made against: the active version and the epoch when it was inserted (filled by the trigger, so
-- every creation path records it). A version from before 086 has no epoch and can never be activated by activation.ts.
ALTER TABLE monitor_managed_bot_versions ADD COLUMN base_version integer;
ALTER TABLE monitor_managed_bot_versions ADD COLUMN base_epoch bigint;
-- The frozen trial list (activation.ts Suite), its digest and the selection policy that made it. Set once.
ALTER TABLE monitor_managed_bot_versions ADD COLUMN suite jsonb CHECK (suite IS NULL OR jsonb_typeof(suite) = 'object');
ALTER TABLE monitor_managed_bot_versions ADD COLUMN suite_digest text CHECK (suite_digest IS NULL OR char_length(suite_digest) = 64);
ALTER TABLE monitor_managed_bot_versions ADD COLUMN policy_version integer;
-- A candidate overtaken by another activation or a rollback (status REJECTED, so the sweep reclaims it).
ALTER TABLE monitor_managed_bot_versions ADD COLUMN expired_at timestamptz;

CREATE FUNCTION monitor_managed_bot_version_base() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b record;
BEGIN
  IF NEW.base_epoch IS NULL THEN
    SELECT active_version, activation_epoch INTO b FROM monitor_managed_bots WHERE id = NEW.managed_bot_id;
    IF FOUND THEN
      NEW.base_version := b.active_version;
      NEW.base_epoch := b.activation_epoch;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER monitor_managed_bot_version_base BEFORE INSERT ON monitor_managed_bot_versions
  FOR EACH ROW EXECUTE FUNCTION monitor_managed_bot_version_base();

CREATE FUNCTION monitor_managed_bot_version_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (OLD.base_epoch IS NOT NULL AND (NEW.base_epoch IS DISTINCT FROM OLD.base_epoch OR NEW.base_version IS DISTINCT FROM OLD.base_version))
     OR (OLD.suite IS NOT NULL AND (NEW.suite IS DISTINCT FROM OLD.suite OR NEW.suite_digest IS DISTINCT FROM OLD.suite_digest
       OR NEW.policy_version IS DISTINCT FROM OLD.policy_version)) THEN
    RAISE EXCEPTION 'the base and trial list of a version are frozen';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER monitor_managed_bot_version_frozen BEFORE UPDATE ON monitor_managed_bot_versions
  FOR EACH ROW EXECUTE FUNCTION monitor_managed_bot_version_frozen();

-- 历史样本默认不拿去二次执行 (design 7.5): what a miss sample may be used for. origin_only: only its own task;
-- local_check: read on this machine, never sent to a runtime; isolated_replay: a synthetic or approved case a
-- candidate may run. Every sample made from a real task starts as origin_only.
ALTER TABLE monitor_managed_bot_samples ADD COLUMN replay_use text NOT NULL DEFAULT 'origin_only'
  CHECK (replay_use IN ('origin_only', 'local_check', 'isolated_replay'));
-- 先用本地代码重建虚构等价物并验证能复现 (7.5 step 2): a made-up sample standing in for one real row-selection miss
-- (equivalent.ts). It has no source task and no inputs; equivalent says what it reproduces and which checks it passed.
-- At most one per real sample; the real sample itself is never changed.
ALTER TABLE monitor_managed_bot_samples ADD COLUMN equivalent_of uuid REFERENCES monitor_managed_bot_samples(id) ON DELETE CASCADE;
ALTER TABLE monitor_managed_bot_samples ADD COLUMN equivalent jsonb;
ALTER TABLE monitor_managed_bot_samples ADD CONSTRAINT monitor_managed_bot_samples_equivalent CHECK (equivalent_of IS NULL
  OR (replay_use = 'isolated_replay' AND source_task_id IS NULL AND inputs_path IS NULL AND jsonb_typeof(equivalent) = 'object'));
CREATE UNIQUE INDEX monitor_managed_bot_samples_one_equivalent ON monitor_managed_bot_samples (equivalent_of) WHERE equivalent_of IS NOT NULL;
-- A candidate held for cases it could not run (缺测) is REJECTED at held_at with the cases and why in reason, so the
-- sweep reclaims its upstream Bot; the version in service keeps serving.
ALTER TABLE monitor_managed_bot_versions ADD COLUMN held_at timestamptz;

ALTER TABLE monitor_lesson_hits ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_lesson_hits FORCE ROW LEVEL SECURITY;
CREATE POLICY monitor_lesson_hits_owner ON monitor_lesson_hits USING (
  organization_id = NULLIF(current_setting('app.org', true), '')::uuid AND
  project_id = NULLIF(current_setting('app.project', true), '')::uuid AND
  user_id = current_setting('app.user', true));
