-- A queued send belongs to one activation. Legacy rows without a binding cannot be dispatched.
ALTER TABLE monitor_channel_sends
  DROP CONSTRAINT monitor_channel_sends_outcome_check,
  ADD CONSTRAINT monitor_channel_sends_outcome_check CHECK
    (outcome IN ('PENDING','SENDING','SENT','FAILED','UNKNOWN','SKIPPED_QUIET','SKIPPED_STALE')),
  ADD COLUMN activated_at timestamptz,
  ADD COLUMN target_hash text,
  ADD COLUMN uncertain boolean NOT NULL DEFAULT false, ADD COLUMN claim_id uuid,
  ADD COLUMN attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN first_attempt_at timestamptz,
  ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN last_attempt_at timestamptz;
CREATE INDEX monitor_channel_ready ON monitor_channel_sends
  (organization_id,project_id,user_id,next_attempt_at) WHERE outcome IN ('PENDING','SENDING');

-- In-place upgrades and credential rotation must also start a new notification window.
CREATE FUNCTION monitor_channel_rebound() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.active_since := clock_timestamp();
  RETURN NEW;
END $$;
CREATE TRIGGER monitor_channel_rebound BEFORE UPDATE OF manifest,manifest_hash,credential_ref ON monitor_plugins
  FOR EACH ROW WHEN (NEW.kind='channel' AND (NEW.manifest IS DISTINCT FROM OLD.manifest
    OR NEW.manifest_hash IS DISTINCT FROM OLD.manifest_hash OR NEW.credential_ref IS DISTINCT FROM OLD.credential_ref))
  EXECUTE FUNCTION monitor_channel_rebound();

CREATE FUNCTION monitor_channel_key_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k monitor_plugin_credentials;
BEGIN
  k := COALESCE(NEW, OLD);
  UPDATE monitor_plugins SET active_since=clock_timestamp() WHERE kind='channel' AND id=k.plugin_id
    AND organization_id=k.organization_id AND project_id=k.project_id AND user_id=k.user_id;
  RETURN NULL;
END $$;
CREATE TRIGGER monitor_channel_key_changed AFTER INSERT OR UPDATE OR DELETE ON monitor_plugin_credentials
  FOR EACH ROW EXECUTE FUNCTION monitor_channel_key_changed();
