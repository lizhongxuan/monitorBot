-- The source turn remains the only copy of the owner's words. Offsets are
-- UTF-16 indices into the original message. RLS is inherited from 100 and 023.
ALTER TABLE monitor_follow_links
  DROP CONSTRAINT monitor_follow_links_until_quote_check,
  ADD CONSTRAINT monitor_follow_links_until_quote_check CHECK (length(until_quote) BETWEEN 1 AND 240),
  ADD COLUMN owns_watch boolean NOT NULL DEFAULT true,
  ADD COLUMN detached_at timestamptz,
  ADD COLUMN choice_turn_id uuid REFERENCES monitor_chat_turns(id) ON DELETE CASCADE,
  ADD COLUMN choice_start integer,
  ADD COLUMN choice_length integer,
  ADD CONSTRAINT follow_choice_span CHECK (
    (choice_turn_id IS NULL AND choice_start IS NULL AND choice_length IS NULL) OR
    (choice_turn_id IS NOT NULL AND choice_start IS NOT NULL AND choice_start >= 0 AND
      choice_length IS NOT NULL AND choice_length BETWEEN 1 AND 240)
  );

-- A later assignment may depend on one specific result. Keep the id even
-- if the link disappears so it cannot be mistaken for an unrelated task.
ALTER TABLE monitor_tasks
  ADD COLUMN follow_link_id uuid,
  ADD COLUMN follow_guard jsonb;

-- Limit the recovery lookup to transitions of the requested check revision.
CREATE INDEX monitor_reminders_watch_revision
  ON monitor_reminders (organization_id, project_id, user_id, task_id, task_revision)
  WHERE kind='RESULT' AND dedupe_key LIKE 'watch:%';
