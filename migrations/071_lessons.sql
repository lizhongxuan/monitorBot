-- D6 改进档案 + D7 子 Bot 评价账（主Bot与子Bot职责设计方案 §5：068_lessons.sql, renumbered to 071: 068 went to the
-- tool boundaries, 069 and 070 to release's 069_token_estimate and 070_pause_end_reason). D6 reuses monitor_improvement_records from 063: no new table, a lesson is only ever
-- marked invalid or retired, never deleted.

-- pattern_digest: the failed check kinds + targets of a rework, so the same miss counts up on one row.
-- attempt: the attempt that made the miss. last_hit_at: when the miss was last seen (retirement counts the
-- capability's tasks accepted after it). hit_key: the rework round that counted the last hit, so a retried job
-- never counts the same round twice. retired_at: set after 30 tasks of the capability in a row without it.
ALTER TABLE monitor_improvement_records ADD COLUMN pattern_digest text CHECK (pattern_digest IS NULL OR char_length(pattern_digest) = 64);
ALTER TABLE monitor_improvement_records ADD COLUMN attempt integer CHECK (attempt IS NULL OR attempt > 0);
ALTER TABLE monitor_improvement_records ADD COLUMN last_hit_at timestamptz;
-- R5 line S: a non-superuser owner only sees the rows of a forced-RLS table after FORCE is lifted.
ALTER TABLE monitor_improvement_records NO FORCE ROW LEVEL SECURITY;
UPDATE monitor_improvement_records SET last_hit_at = updated_at;
ALTER TABLE monitor_improvement_records FORCE ROW LEVEL SECURITY;
ALTER TABLE monitor_improvement_records ALTER COLUMN last_hit_at SET DEFAULT clock_timestamp();
ALTER TABLE monitor_improvement_records ALTER COLUMN last_hit_at SET NOT NULL;
ALTER TABLE monitor_improvement_records ADD COLUMN hit_key text CHECK (hit_key IS NULL OR char_length(hit_key) <= 200);
ALTER TABLE monitor_improvement_records ADD COLUMN retired_at timestamptz;
-- Who marked it invalid: the owner on the sub-Bot page, or moni (improvement_record_write invalidate).
ALTER TABLE monitor_improvement_records ADD COLUMN invalidated_by text CHECK (invalidated_by IS NULL OR invalidated_by IN ('owner', 'moni'));
CREATE UNIQUE INDEX monitor_improvement_records_pattern ON monitor_improvement_records (organization_id, project_id, user_id, capability, pattern_digest)
  WHERE pattern_digest IS NOT NULL;
CREATE INDEX monitor_improvement_records_live ON monitor_improvement_records (organization_id, project_id, user_id, capability, hits DESC)
  WHERE invalidated_at IS NULL AND retired_at IS NULL;

-- D5 撤回 takes back a lesson change too (作废 / 自动去掉 → put it back; a new lesson → mark it invalid).
ALTER TABLE monitor_revocations DROP CONSTRAINT monitor_revocations_object_type_check;
ALTER TABLE monitor_revocations ADD CONSTRAINT monitor_revocations_object_type_check
  CHECK (object_type IN ('preference', 'combination', 'lesson'));

-- D7: by capability (like the lessons), so a sub-Bot built again keeps its numbers. Four numbers only, no rates.
-- tasks: tasks of the capability that passed acceptance; first_pass: of them, the ones whose first acceptance
-- passed; reworks: rework rounds over all task revisions; last_failed_at: the newest failed acceptance.
-- security_invoker: the member's own row-level security applies to the tables underneath.
CREATE VIEW monitor_bot_scorecard WITH (security_invoker = true) AS
WITH runs AS (
  SELECT r.organization_id, r.project_id, r.user_id, b.capability, r.task_id, r.task_revision, r.attempt, r.status, r.rework
    FROM monitor_managed_bot_runs r JOIN monitor_managed_bots b ON b.id = r.managed_bot_id
   WHERE r.kind = 'task' AND r.task_id IS NOT NULL AND r.status IN ('PASSED', 'FAILED')
), per_task AS (
  SELECT organization_id, project_id, user_id, capability, task_id, bool_or(status = 'PASSED') AS passed,
         (array_agg(status ORDER BY task_revision, attempt))[1] = 'PASSED' AS first_pass
    FROM runs GROUP BY organization_id, project_id, user_id, capability, task_id
), per_revision AS (
  SELECT organization_id, project_id, user_id, capability, task_id, task_revision, max(rework) AS rework
    FROM runs GROUP BY organization_id, project_id, user_id, capability, task_id, task_revision
), failures AS (
  SELECT a.organization_id, a.project_id, a.user_id, b.capability, max(a.checked_at) AS last_failed_at
    FROM monitor_task_acceptance_results a JOIN monitor_managed_bots b ON b.id = a.managed_bot_id
   WHERE a.verdict = 'FAILED' GROUP BY a.organization_id, a.project_id, a.user_id, b.capability
), caps AS (
  SELECT DISTINCT organization_id, project_id, user_id, capability FROM monitor_managed_bots
)
SELECT c.organization_id, c.project_id, c.user_id, c.capability,
       coalesce((SELECT count(*) FILTER (WHERE t.passed) FROM per_task t WHERE t.organization_id = c.organization_id
         AND t.project_id = c.project_id AND t.user_id = c.user_id AND t.capability = c.capability), 0)::int AS tasks,
       coalesce((SELECT count(*) FILTER (WHERE t.passed AND t.first_pass) FROM per_task t WHERE t.organization_id = c.organization_id
         AND t.project_id = c.project_id AND t.user_id = c.user_id AND t.capability = c.capability), 0)::int AS first_pass,
       coalesce((SELECT sum(p.rework) FROM per_revision p WHERE p.organization_id = c.organization_id
         AND p.project_id = c.project_id AND p.user_id = c.user_id AND p.capability = c.capability), 0)::int AS reworks,
       (SELECT f.last_failed_at FROM failures f WHERE f.organization_id = c.organization_id
         AND f.project_id = c.project_id AND f.user_id = c.user_id AND f.capability = c.capability) AS last_failed_at
  FROM caps c;
