-- R6 review fixes. New columns only; no row of an existing table is changed.

-- P0-2: the verification inputs (test files, manifests, runner configs) frozen
-- at a revision's first check, and the main Bot's own check files (name -> sha256).
ALTER TABLE monitor_task_acceptance_criteria ADD COLUMN frozen_inputs jsonb;
ALTER TABLE monitor_task_acceptance_criteria ADD COLUMN check_files jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE OR REPLACE FUNCTION monitor_acceptance_criteria_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.checks IS DISTINCT FROM OLD.checks OR NEW.rework_budget IS DISTINCT FROM OLD.rework_budget
     OR NEW.workspace_path IS DISTINCT FROM OLD.workspace_path OR NEW.task_revision IS DISTINCT FROM OLD.task_revision
     OR NEW.check_files IS DISTINCT FROM OLD.check_files THEN
    RAISE EXCEPTION 'acceptance criteria of a revision are frozen';
  END IF;
  -- Inputs are frozen once; later checks may only add new test files to the set.
  IF OLD.frozen_inputs IS NOT NULL AND (NEW.frozen_inputs IS NULL OR NOT NEW.frozen_inputs @> OLD.frozen_inputs) THEN
    RAISE EXCEPTION 'frozen verification inputs cannot change';
  END IF;
  RETURN NEW;
END $$;

-- P1-5: failures are counted per exchange (one plan or one trial/sample run),
-- not by the claims of the long job that drives them.
ALTER TABLE monitor_task_plans ADD COLUMN errors integer NOT NULL DEFAULT 0;
-- P2-2: since when this plan exchange has been waiting for an unreachable executor (cleared when it answers).
ALTER TABLE monitor_task_plans ADD COLUMN offline_since timestamptz;
ALTER TABLE monitor_managed_bot_runs ADD COLUMN errors integer NOT NULL DEFAULT 0;

-- P1-7 / P2-6: a miss sample keeps a copy of the task folder's inputs from
-- before the sub-Bot ran, the main Bot's check files, and a hash of its checks.
ALTER TABLE monitor_managed_bot_samples ADD COLUMN inputs_path text;
ALTER TABLE monitor_managed_bot_samples ADD COLUMN check_files jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE monitor_managed_bot_samples ADD COLUMN checks_hash text;
