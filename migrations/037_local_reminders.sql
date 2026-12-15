-- PA-15 (line B2): local reminders. One row per member per alert, recovery notice or task
-- result. GENERATED = stored on this machine, SHOWN = the open window displayed it,
-- READ = the member opened or marked it. A notice whose delivery is UNKNOWN has no row yet.
-- Reminder text is data: nothing here is ever sent to a Bot or turned into a task.
CREATE TABLE monitor_reminders (
  id uuid PRIMARY KEY,
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('ALERT', 'RECOVERY', 'RESULT')),
  dedupe_key text NOT NULL CHECK (char_length(dedupe_key) BETWEEN 1 AND 200),
  notification_id uuid,
  event_id uuid,
  task_id uuid,
  task_revision integer CHECK (task_revision > 0),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
  body text NOT NULL DEFAULT '' CHECK (char_length(body) <= 2000),
  state text NOT NULL DEFAULT 'GENERATED' CHECK (state IN ('GENERATED', 'SHOWN', 'READ')),
  show_attempts integer NOT NULL DEFAULT 0 CHECK (show_attempts >= 0),
  last_show_error text CHECK (char_length(last_show_error) <= 64),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  shown_at timestamptz,
  read_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (organization_id, project_id, user_id, dedupe_key),
  CHECK (kind = 'RESULT' OR notification_id IS NOT NULL),
  CHECK (kind <> 'RESULT' OR (task_id IS NOT NULL AND task_revision IS NOT NULL)),
  FOREIGN KEY (organization_id, project_id, user_id)
    REFERENCES project_memberships(organization_id, project_id, user_id),
  FOREIGN KEY (organization_id, project_id, notification_id)
    REFERENCES notifications(organization_id, project_id, id)
);
CREATE INDEX monitor_reminders_recent ON monitor_reminders (organization_id, project_id, user_id, created_at DESC, id DESC);
CREATE INDEX monitor_reminders_notification ON monitor_reminders (organization_id, project_id, notification_id);

-- Which task a monitoring rule was set up for, so its alerts name that task.
CREATE TABLE monitor_task_monitors (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  rule_id uuid NOT NULL,
  user_id text NOT NULL,
  task_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, rule_id),
  FOREIGN KEY (organization_id, project_id, rule_id) REFERENCES rules(organization_id, project_id, id),
  FOREIGN KEY (organization_id, project_id, user_id, task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE
);

-- Where each member's task-result scan resumes (a pg_snapshot_xmin, as taskChanges uses).
CREATE TABLE monitor_reminder_cursors (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  task_cursor xid8 NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id),
  FOREIGN KEY (organization_id, project_id, user_id)
    REFERENCES project_memberships(organization_id, project_id, user_id)
);

-- The worker writes for every member of the project; the API filters by member.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['monitor_reminders', 'monitor_task_monitors', 'monitor_reminder_cursors'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY app_tenant_scope ON %I USING (' ||
      'organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND ' ||
      'project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid' ||
      ') WITH CHECK (' ||
      'organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND ' ||
      'project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid)', t);
  END LOOP;
END $$;
