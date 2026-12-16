-- Tool registry final test fixes (2026-12-16 audit).

-- P1-7: a cancelled task is its own final state (it was a pause that could be resumed).
-- cancel_reason is set when the owner cancels; a running task first stops (PAUSING),
-- and the stop then ends it as CANCELLED instead of PAUSED.
DO $$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
   WHERE conrelid = 'monitor_tasks'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%''NEEDS_CONFIRM''%' LOOP
    EXECUTE format('ALTER TABLE monitor_tasks DROP CONSTRAINT %I', c);
  END LOOP;
  IF (SELECT count(*) FROM pg_constraint WHERE conrelid = 'monitor_tasks'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%''NEEDS_CONFIRM''%') > 0 THEN RAISE EXCEPTION 'monitor_tasks status check not found'; END IF;
END $$;
ALTER TABLE monitor_tasks
  ADD CONSTRAINT monitor_tasks_status CHECK (status IN
    ('QUEUED','RUNNING','PAUSING','PAUSED','NEEDS_CONFIRM','CHECKING','DONE','FAILED','UNKNOWN','CANCELLED')),
  ADD COLUMN cancel_reason text CHECK (char_length(cancel_reason) BETWEEN 1 AND 300);

-- P1-9 / P2-6: NOTICE is a reminder about MonitorBot itself (a pause that ended, a card that expired):
-- no alert notification and no task result behind it.
ALTER TABLE monitor_reminders DROP CONSTRAINT monitor_reminders_kind, DROP CONSTRAINT monitor_reminders_notice;
ALTER TABLE monitor_reminders
  ADD CONSTRAINT monitor_reminders_kind CHECK (kind IN ('ALERT', 'RECOVERY', 'RESULT', 'STALE', 'NOTICE')),
  ADD CONSTRAINT monitor_reminders_notice CHECK (kind IN ('RESULT', 'STALE', 'NOTICE') OR notification_id IS NOT NULL);

-- P1-9 (design 6.11): a pause of a rule or collector by moni has a reason and a deadline. At the deadline the
-- worker resumes exactly what was paused (same running and current version) and reminds the owner; when the
-- configuration changed meanwhile it does not resume and the reminder says why. One open pause per configuration.
CREATE TABLE monitor_config_pauses (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  config_type text NOT NULL CHECK (config_type IN ('rule', 'collector')),
  config_id uuid NOT NULL,
  name text NOT NULL DEFAULT '' CHECK (char_length(name) <= 200),
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 300),
  paused_until timestamptz NOT NULL,
  running_version integer,
  current_version integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended_at timestamptz,
  end_reason text CHECK (end_reason IN ('resumed', 'expired_resumed', 'expired_kept', 'already_running')),
  FOREIGN KEY (organization_id, project_id, user_id) REFERENCES project_memberships(organization_id, project_id, user_id)
);
CREATE UNIQUE INDEX monitor_config_pauses_open ON monitor_config_pauses (organization_id, project_id, user_id, config_type, config_id) WHERE ended_at IS NULL;
CREATE INDEX monitor_config_pauses_due ON monitor_config_pauses (paused_until) WHERE ended_at IS NULL;

DO $$
BEGIN
  EXECUTE 'ALTER TABLE monitor_config_pauses ENABLE ROW LEVEL SECURITY';
  EXECUTE 'ALTER TABLE monitor_config_pauses FORCE ROW LEVEL SECURITY';
  EXECUTE 'CREATE POLICY monitor_config_pauses_owner ON monitor_config_pauses USING (' ||
    'organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND ' ||
    'project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid AND ' ||
    'user_id = current_setting(''app.user'', true))';
END $$;

-- P1-10: what an executor card asked for (tool and input), so the same request the owner already allowed in this
-- task revision is not asked again (read-only requests only; see authorizeCard).
ALTER TABLE monitor_confirmations ADD COLUMN content_digest text;

-- P2-16 (design 7.7): what closing an alert says about its rule. Every closed event counts; a false alarm also counts
-- as a false positive, so a rule's false-positive rate is false_positives / closed_events (rule_manage list shows it).
ALTER TABLE rules ADD COLUMN closed_events integer NOT NULL DEFAULT 0 CHECK (closed_events >= 0),
  ADD COLUMN false_positives integer NOT NULL DEFAULT 0 CHECK (false_positives >= 0);
