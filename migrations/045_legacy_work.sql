-- PA-18 (R5 line S): structure for the work that existed before the personal
-- assistant. Structure only: SQL migrations run once, so the marking itself is
-- server/desktop/legacy-work.ts (migrateLegacyWork), which every entry point
-- runs at start and which is safe to repeat. This file must not reference
-- objects added by 040-044 (another line), and moves no data.
--
-- Old tasks are monitor_goal_runs (020). A legacy goal run is a frozen record
-- of the old assistant: it is listed read-only with its legacy chat (027) and
-- is never refreshed, stopped or driven again.
--
-- Old monitors (monitor_requests, rules, collectors) keep running exactly as
-- they are: legacy_at is only a label ("旧监控"). It changes no status, no
-- approval, no recipient, adds no monitor_task_monitors link and no grant.
ALTER TABLE monitor_goal_runs ADD COLUMN legacy_at timestamptz;
ALTER TABLE monitor_requests ADD COLUMN legacy_at timestamptz;
ALTER TABLE rules ADD COLUMN legacy_at timestamptz;
ALTER TABLE collectors ADD COLUMN legacy_at timestamptz;

-- The label is one-way, like monitor_chats.legacy_at (027).
CREATE FUNCTION monitor_legacy_one_way() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.legacy_at IS NOT NULL AND NEW.legacy_at IS DISTINCT FROM OLD.legacy_at THEN
    RAISE EXCEPTION 'legacy work stays legacy' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER monitor_goal_runs_legacy_one_way BEFORE UPDATE OF legacy_at ON monitor_goal_runs
  FOR EACH ROW EXECUTE FUNCTION monitor_legacy_one_way();
CREATE TRIGGER monitor_requests_legacy_one_way BEFORE UPDATE OF legacy_at ON monitor_requests
  FOR EACH ROW EXECUTE FUNCTION monitor_legacy_one_way();
CREATE TRIGGER rules_legacy_one_way BEFORE UPDATE OF legacy_at ON rules
  FOR EACH ROW EXECUTE FUNCTION monitor_legacy_one_way();
CREATE TRIGGER collectors_legacy_one_way BEFORE UPDATE OF legacy_at ON collectors
  FOR EACH ROW EXECUTE FUNCTION monitor_legacy_one_way();

-- A legacy goal run is read-only: nothing about it changes once marked.
CREATE FUNCTION monitor_goal_runs_legacy_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.legacy_at IS NOT NULL THEN
    RAISE EXCEPTION 'legacy goal run is read-only' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER monitor_goal_runs_legacy_frozen BEFORE UPDATE ON monitor_goal_runs
  FOR EACH ROW EXECUTE FUNCTION monitor_goal_runs_legacy_frozen();

CREATE INDEX monitor_goal_runs_legacy ON monitor_goal_runs (organization_id, project_id, user_id, created_at DESC)
  WHERE legacy_at IS NOT NULL;
