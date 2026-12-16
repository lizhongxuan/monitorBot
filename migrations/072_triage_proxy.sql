-- D2 规则先判、例外细查 + D3 提问经 moni（主Bot与子Bot职责设计方案 §5: "D2、D3、D4 不需要新表"; the only new table
-- is the record of moni's answers, which D3 and D5 both need: the sub-session shows it with its source, "不对" voids it,
-- and the revoke card lists it). Only adds; released migrations stay as they are.

-- D2: a triage (the 7.7 investigation) has the correlation key of 004, so one correlated event is triaged once, and
-- its sub-Bot may also answer UNKNOWN ("判不了"). evidence: the sub-Bot's evidence lines. owner_choice: the owner's
-- answer on the 要你看 card (risk = 算有风险，提醒我; pass = 算正常).
ALTER TABLE monitor_event_investigations ADD COLUMN correlation_key text CHECK (correlation_key IS NULL OR char_length(correlation_key) <= 1200);
ALTER TABLE monitor_event_investigations DROP CONSTRAINT monitor_event_investigations_verdict_check;
ALTER TABLE monitor_event_investigations ADD CONSTRAINT monitor_event_investigations_verdict_check
  CHECK (verdict IN ('RISK', 'FALSE_ALARM', 'PASS', 'UNKNOWN'));
ALTER TABLE monitor_event_investigations ADD COLUMN evidence jsonb NOT NULL DEFAULT '[]'
  CHECK (jsonb_typeof(evidence) = 'array' AND jsonb_array_length(evidence) <= 5);
ALTER TABLE monitor_event_investigations ADD COLUMN owner_choice text CHECK (owner_choice IS NULL OR owner_choice IN ('risk', 'pass'));
ALTER TABLE monitor_event_investigations ADD COLUMN decided_at timestamptz;
-- Why the rule could not decide, as the 细查记录 section shows it.
ALTER TABLE monitor_event_investigations ADD COLUMN reasons text NOT NULL DEFAULT '' CHECK (char_length(reasons) <= 2000);
-- MONITOR_TRIAGE_PER_RULE_DAY counts the triages of one rule opened today.
CREATE INDEX monitor_event_investigations_rule_day ON monitor_event_investigations (organization_id, project_id, user_id, rule_id, created_at);
CREATE INDEX monitor_event_investigations_task ON monitor_event_investigations (organization_id, project_id, user_id, task_id);

-- D3: one row per answer moni gave a sub-Bot on the owner's behalf. source_kind/source_ref name the one place the
-- answer comes from (the task's requirement text, a preference, or a decision pattern already 'auto'); quote is the
-- words in it that answer the question, checked by the server to be there. VOID: the owner said "不对" and gave
-- their own answer (corrected), which became a new revision of the task.
CREATE TABLE monitor_proxy_answers (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid PRIMARY KEY,
  task_id uuid NOT NULL,
  task_revision integer NOT NULL CHECK (task_revision > 0),
  attempt integer NOT NULL CHECK (attempt > 0),
  question text NOT NULL CHECK (char_length(question) BETWEEN 1 AND 400),
  answer text NOT NULL CHECK (char_length(answer) BETWEEN 1 AND 1000),
  source_kind text NOT NULL CHECK (source_kind IN ('spec', 'preference', 'decision')),
  source_ref text NOT NULL CHECK (char_length(source_ref) BETWEEN 1 AND 100),
  source_label text NOT NULL CHECK (char_length(source_label) BETWEEN 1 AND 200),
  quote text NOT NULL CHECK (char_length(quote) BETWEEN 1 AND 200),
  -- The whole text the quote is in, as it was when moni answered (the 出处 link shows it with the quote marked).
  source_text text NOT NULL CHECK (char_length(source_text) BETWEEN 1 AND 4000),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'VOID')),
  corrected text CHECK (corrected IS NULL OR char_length(corrected) BETWEEN 1 AND 1000),
  corrected_revision integer,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  voided_at timestamptz,
  UNIQUE (task_id, task_revision, attempt),
  FOREIGN KEY (organization_id, project_id, user_id, task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE
);
CREATE INDEX monitor_proxy_answers_owner ON monitor_proxy_answers (organization_id, project_id, user_id, created_at DESC);

-- D5: a proxy answer is a revocable change (taking it back = giving the right answer in place).
ALTER TABLE monitor_revocations DROP CONSTRAINT monitor_revocations_object_type_check;
ALTER TABLE monitor_revocations ADD CONSTRAINT monitor_revocations_object_type_check
  CHECK (object_type IN ('preference', 'combination', 'lesson', 'proxy'));

DO $$
BEGIN
  EXECUTE 'ALTER TABLE monitor_proxy_answers ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE monitor_proxy_answers FORCE ROW LEVEL SECURITY';
  EXECUTE 'CREATE POLICY monitor_proxy_answers_owner ON monitor_proxy_answers USING (' ||
    'organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND ' ||
    'project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid AND ' ||
    'user_id = current_setting(''app.user'', true))';
END $$;
