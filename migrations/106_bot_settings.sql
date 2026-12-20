-- Local preferences belong to a member, never to a shared executor profile.
CREATE TABLE monitor_bot_settings (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, user_id text NOT NULL,
  revision integer NOT NULL DEFAULT 0,
  upkeep boolean NOT NULL DEFAULT true,
  frequency text NOT NULL DEFAULT 'night' CHECK (frequency IN ('night','week')),
  since_at timestamptz,
  idle_days integer NOT NULL DEFAULT 5 CHECK (idle_days IN (0,3,5,7,14)),
  voice text NOT NULL DEFAULT '' CHECK (char_length(voice)<=300),
  PRIMARY KEY (organization_id,project_id,user_id),
  FOREIGN KEY (organization_id,project_id,user_id) REFERENCES project_memberships(organization_id,project_id,user_id)
);
-- Store only identifiers and previous index flags. No quotes, preference values or message bodies.
CREATE TABLE monitor_bot_settings_log (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, user_id text NOT NULL,
  request_id uuid NOT NULL, digest text NOT NULL,
  action text NOT NULL CHECK (action IN ('save','manual','scheduled','undo','joined')),
  finished_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  slot_at timestamptz, checked integer NOT NULL DEFAULT 0, missing integer NOT NULL DEFAULT 0,
  changes jsonb NOT NULL DEFAULT '[]', failed boolean NOT NULL DEFAULT false,
  reverted integer, skipped integer,
  PRIMARY KEY (organization_id,project_id,user_id,request_id),
  FOREIGN KEY (organization_id,project_id,user_id) REFERENCES monitor_bot_settings ON DELETE CASCADE
);
CREATE INDEX monitor_bot_last_run ON monitor_bot_settings_log(organization_id,project_id,user_id,finished_at DESC)
  WHERE action IN ('manual','scheduled');
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['monitor_bot_settings','monitor_bot_settings_log'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY owner ON %I USING (
      organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND
      project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid AND
      user_id = current_setting(''app.user'', true))', t);
  END LOOP;
END $$;
-- One source marker per memory version. Editing or forgetting invalidates its rollback token.
ALTER TABLE monitor_preferences ADD COLUMN missing_source boolean NOT NULL DEFAULT false,
  ADD COLUMN source_run uuid;
CREATE FUNCTION monitor_invalidate_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.missing_source := false;
  NEW.source_run := NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER monitor_source_version BEFORE UPDATE OF updated_at,status,chat_id,turn_id ON monitor_preferences
  FOR EACH ROW EXECUTE FUNCTION monitor_invalidate_source();

-- Ledger records real stage, revision and attempt changes, unlike updated_at (also written by polling).
CREATE INDEX monitor_task_last_progress ON monitor_task_events(organization_id,project_id,user_id,task_id,at DESC);
