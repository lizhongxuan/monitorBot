-- R4 line D: fixes for the R3 review (P1-2, P1-3, P1-4).

-- P1-2: a version is RECLAIMING while its upstream Bot is being deleted; bind
-- refuses it, so no task can be put on a Bot that is going away. retired_at
-- starts the rollback window of a replaced version.
ALTER TABLE monitor_managed_bot_versions DROP CONSTRAINT monitor_managed_bot_versions_status_check;
ALTER TABLE monitor_managed_bot_versions ADD CONSTRAINT monitor_managed_bot_versions_status_check
  CHECK (status IN ('CREATING','CANDIDATE','ACTIVE','REJECTED','RETIRED','RECLAIMING','RECLAIMED','UNKNOWN'));
ALTER TABLE monitor_managed_bot_versions ADD COLUMN retired_at timestamptz;

-- P1-2: misses the verifier caught belong to the capability, so a sub-Bot
-- created again after an idle reclaim still has to pass them.
ALTER TABLE monitor_managed_bot_samples ADD COLUMN capability text;

-- R5 line S: 025 forces RLS on these tables, so an owner that is not a
-- superuser would see no rows here (no app.org is set during migrations):
-- the backfills would change nothing and SET NOT NULL would then fail on any
-- old sample. Same pattern as 023/027: lift FORCE for the backfill and put it
-- back in this one migration transaction. monitor_managed_bots is read by the
-- join, so it is lifted too.
ALTER TABLE monitor_managed_bots NO FORCE ROW LEVEL SECURITY;
ALTER TABLE monitor_managed_bot_versions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE monitor_managed_bot_samples NO FORCE ROW LEVEL SECURITY;
UPDATE monitor_managed_bot_versions SET retired_at = coalesce(promoted_at, created_at) WHERE status = 'RETIRED';
-- Old data: every sample has its Bot (025: FOREIGN KEY ... ON DELETE CASCADE
-- on the same owner keys), so with RLS lifted every old sample gets the
-- capability of its Bot and none is left NULL for SET NOT NULL below.
UPDATE monitor_managed_bot_samples s SET capability = b.capability
  FROM monitor_managed_bots b
 WHERE b.organization_id = s.organization_id AND b.project_id = s.project_id
   AND b.user_id = s.user_id AND b.id = s.managed_bot_id AND s.capability IS NULL;
ALTER TABLE monitor_managed_bots FORCE ROW LEVEL SECURITY;
ALTER TABLE monitor_managed_bot_versions FORCE ROW LEVEL SECURITY;
ALTER TABLE monitor_managed_bot_samples FORCE ROW LEVEL SECURITY;
ALTER TABLE monitor_managed_bot_samples ALTER COLUMN capability SET NOT NULL;
CREATE INDEX monitor_managed_bot_samples_capability
  ON monitor_managed_bot_samples (organization_id, project_id, user_id, capability, created_at);

-- P1-4: a sending process renews this while its send is in flight; a send is
-- only taken over when the job is stale AND this lease has run out.
ALTER TABLE monitor_tasks ADD COLUMN send_lease_until timestamptz;

-- P1-3: a managed task's executor is its sub-Bot AND configuration version
-- (each version is its own upstream Bot). Moving a task to another version
-- ends its grants and open confirmations like any other reassignment.
CREATE OR REPLACE FUNCTION monitor_task_executor(managed_bot_id text, managed_version integer, bot_id text)
  RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN managed_bot_id IS NOT NULL THEN managed_bot_id || ':v' || coalesce(managed_version, 0) ELSE bot_id END
$$;

CREATE OR REPLACE FUNCTION monitor_tasks_void_authorizations() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE reason text;
BEGIN
  IF NEW.revision <> OLD.revision THEN
    reason := '任务需求已改为第 ' || NEW.revision || ' 版';
  ELSIF monitor_task_executor(OLD.managed_bot_id, OLD.managed_version, OLD.bot_id) IS NOT NULL
    AND monitor_task_executor(NEW.managed_bot_id, NEW.managed_version, NEW.bot_id)
      IS DISTINCT FROM monitor_task_executor(OLD.managed_bot_id, OLD.managed_version, OLD.bot_id) THEN
    reason := '任务已改派给其他执行者';
  ELSE
    RETURN NULL;
  END IF;
  UPDATE monitor_confirmations SET state = 'REVOKED', decided_at = clock_timestamp(), void_reason = reason
   WHERE organization_id = NEW.organization_id AND project_id = NEW.project_id AND user_id = NEW.user_id
     AND task_id = NEW.id AND state IN ('PENDING', 'APPROVED');
  UPDATE monitor_grants SET revoked_at = clock_timestamp(), revoke_reason = reason
   WHERE organization_id = NEW.organization_id AND project_id = NEW.project_id AND user_id = NEW.user_id
     AND task_id = NEW.id AND revoked_at IS NULL;
  RETURN NULL;
END $$;
DROP TRIGGER monitor_tasks_void_authorizations ON monitor_tasks;
CREATE TRIGGER monitor_tasks_void_authorizations AFTER UPDATE OF revision, bot_id, managed_bot_id, managed_version ON monitor_tasks
  FOR EACH ROW EXECUTE FUNCTION monitor_tasks_void_authorizations();
