-- PA-02b: scoped grants that widen a task's default folder, and the reason a
-- confirmation stopped being usable.
--
-- A grant always belongs to one task revision and one executor. A new
-- revision, another executor, a revoke or the expiry ends it. A grant only
-- comes from one approved scope.expand confirmation, which it uses up.
-- The per-use actions (ALWAYS_CONFIRM) can never be a grant.

ALTER TABLE monitor_confirmations
  -- Why a confirmation was voided (REVOKED), shown to the owner.
  ADD COLUMN void_reason text CHECK (char_length(void_reason) <= 200),
  -- What the owner is asked to approve when no executor card exists:
  -- {category, target, grant?: {kind, scope, expiresInMs}, executor}.
  ADD COLUMN request jsonb;

CREATE TABLE monitor_grants (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  task_id uuid NOT NULL,
  task_revision integer NOT NULL CHECK (task_revision > 0),
  -- coalesce(managed_bot_id, bot_id) of the task when the grant was approved.
  executor text,
  kind text NOT NULL CHECK (kind IN ('path', 'project', 'action')),
  -- path: {path, access: read|write, branch?}; project: {project, branch?};
  -- action: {action, branch?}. Only scoped categories, never a per-use action.
  scope jsonb NOT NULL CHECK (jsonb_typeof(scope) = 'object' AND (
    (kind = 'path' AND scope->>'path' LIKE '/%' AND scope->>'access' IN ('read', 'write')) OR
    (kind = 'project' AND char_length(scope->>'project') BETWEEN 1 AND 200) OR
    (kind = 'action' AND scope->>'action' IN ('query', 'collect', 'inspect', 'retry', 'backfill', 'develop', 'test')))),
  source_confirmation_id uuid NOT NULL UNIQUE REFERENCES monitor_confirmations(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoke_reason text CHECK (char_length(revoke_reason) <= 200),
  CHECK (expires_at > created_at),
  CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL)),
  FOREIGN KEY (organization_id, project_id, user_id, task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE
);
CREATE INDEX monitor_grants_task ON monitor_grants (organization_id, project_id, user_id, task_id, created_at DESC);

ALTER TABLE monitor_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_grants FORCE ROW LEVEL SECURITY;
CREATE POLICY monitor_grants_owner ON monitor_grants USING (
  organization_id = NULLIF(current_setting('app.org', true), '')::uuid AND
  project_id = NULLIF(current_setting('app.project', true), '')::uuid AND
  user_id = current_setting('app.user', true));

-- Changing a task's revision or reassigning it to another executor ends its
-- grants and open confirmations at once, whatever code path made the change.
-- A first binding (NULL -> Bot) is not a reassignment.
CREATE FUNCTION monitor_tasks_void_authorizations() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE reason text;
BEGIN
  IF NEW.revision <> OLD.revision THEN
    reason := '任务需求已改为第 ' || NEW.revision || ' 版';
  ELSIF coalesce(OLD.managed_bot_id, OLD.bot_id) IS NOT NULL
    AND coalesce(NEW.managed_bot_id, NEW.bot_id) IS DISTINCT FROM coalesce(OLD.managed_bot_id, OLD.bot_id) THEN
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
CREATE TRIGGER monitor_tasks_void_authorizations AFTER UPDATE OF revision, bot_id, managed_bot_id ON monitor_tasks
  FOR EACH ROW EXECUTE FUNCTION monitor_tasks_void_authorizations();
