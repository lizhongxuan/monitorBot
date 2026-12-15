-- PA-18 (line C): conversations from before the personal assistant become
-- explicit read-only sub sessions. 023 already listed them as kind='sub';
-- legacy_at makes "read-only" a database fact instead of a UI choice.
ALTER TABLE monitor_chats ADD COLUMN legacy_at timestamptz;

-- Same pattern as 023: the owner bypasses RLS only while it is not forced.
ALTER TABLE monitor_chats NO FORCE ROW LEVEL SECURITY;
UPDATE monitor_chats SET legacy_at = clock_timestamp()
 WHERE kind = 'sub' AND task_id IS NULL AND legacy_at IS NULL;
ALTER TABLE monitor_chats FORCE ROW LEVEL SECURITY;

-- A legacy chat never becomes a task session or the main session.
ALTER TABLE monitor_chats ADD CONSTRAINT monitor_chats_legacy_shape
  CHECK (legacy_at IS NULL OR (kind = 'sub' AND task_id IS NULL));

-- Legacy is one-way, and a legacy chat takes no new turns. Existing turns stay
-- readable; nothing here deletes or rewrites history.
CREATE FUNCTION monitor_chats_legacy_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'monitor_chats' THEN
    IF OLD.legacy_at IS NOT NULL AND NEW.legacy_at IS NULL THEN
      RAISE EXCEPTION 'legacy chat stays read-only' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM monitor_chats c WHERE c.id = NEW.chat_id AND c.legacy_at IS NOT NULL) THEN
    RAISE EXCEPTION 'legacy chat is read-only' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER monitor_chats_legacy_guard BEFORE UPDATE OF legacy_at ON monitor_chats
  FOR EACH ROW EXECUTE FUNCTION monitor_chats_legacy_guard();
CREATE TRIGGER monitor_chat_turns_legacy_guard BEFORE INSERT ON monitor_chat_turns
  FOR EACH ROW EXECUTE FUNCTION monitor_chats_legacy_guard();
