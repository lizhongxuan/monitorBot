-- A follow-up can change where this revision replies without moving the task,
-- its goal, or an earlier revision. NULL keeps the main reminder path.
ALTER TABLE monitor_task_revisions
  ADD COLUMN reply_chat_id uuid,
  ADD COLUMN result_id uuid,
  ADD COLUMN result_chat_id uuid,
  ADD COLUMN result_at timestamptz,
  ADD COLUMN result_status text,
  ADD COLUMN result_title text,
  ADD COLUMN result_summary text,
  ADD COLUMN result_attempt integer,
  ADD FOREIGN KEY (organization_id,project_id,user_id,reply_chat_id)
    REFERENCES monitor_chats(organization_id,project_id,user_id,id),
  ADD FOREIGN KEY (organization_id,project_id,user_id,result_chat_id)
    REFERENCES monitor_chats(organization_id,project_id,user_id,id);

CREATE INDEX monitor_revision_chat_results ON monitor_task_revisions
  (organization_id,project_id,user_id,result_chat_id,result_at DESC,result_id DESC)
  WHERE result_chat_id IS NOT NULL;

-- A receipt is part of the same commit as the terminal state. A repeated
-- poll or title change cannot create a second reply. Never create a fake
-- user turn or put a worker's private thread in the conversation.
CREATE FUNCTION monitor_capture_chat_result() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE monitor_task_revisions SET
    result_id=gen_random_uuid(), result_at=clock_timestamp(), result_status=NEW.status,
    result_title=NEW.title, result_summary=NEW.summary, result_attempt=NEW.attempt,
    result_chat_id=coalesce(reply_chat_id,NEW.chat_id)
  WHERE organization_id=NEW.organization_id AND project_id=NEW.project_id AND user_id=NEW.user_id
    AND task_id=NEW.id AND revision=NEW.revision AND result_id IS NULL
    AND (reply_chat_id IS NOT NULL OR (NEW.owner_kind='sub' AND NEW.chat_id IS NOT NULL));
  RETURN NULL;
END $$;

CREATE TRIGGER monitor_task_chat_result AFTER UPDATE OF status ON monitor_tasks
  FOR EACH ROW WHEN (NEW.status IN ('DONE','FAILED') AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION monitor_capture_chat_result();
