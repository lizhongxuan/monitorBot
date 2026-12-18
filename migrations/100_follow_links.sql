-- Liveliness v1 (docs/个人助理/MonitorBot生命感设计方案.md §3.2): a result handed over in one message depends on a
-- local check (a watch task) handed over in the same message, watched until the time the owner wrote in that message.
-- Only ids and the owner's deadline are kept here. The result, the check's state and the owner's later changes are
-- read from their own tables each time, so nothing is copied and nothing goes stale.
-- result_revision / check_revision are the revisions when the link was made: a later revision the owner asked for
-- (not one that only carries an answer to a question) ends the link when it is read.
-- New table only; monitor_reminders is not altered (065, 066 and 073 rewrite its CHECK).
CREATE TABLE monitor_follow_links (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid NOT NULL,
  chat_id uuid NOT NULL,
  source_turn_id uuid NOT NULL,
  result_task_id uuid NOT NULL,
  result_revision integer NOT NULL CHECK (result_revision > 0),
  check_task_id uuid NOT NULL,
  check_revision integer NOT NULL CHECK (check_revision > 0),
  until_quote text NOT NULL CHECK (char_length(until_quote) BETWEEN 1 AND 40),
  until_at timestamptz NOT NULL,
  time_zone text NOT NULL CHECK (char_length(time_zone) BETWEEN 1 AND 64),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id, id),
  UNIQUE (organization_id, project_id, user_id, source_turn_id, result_task_id, check_task_id),
  CHECK (result_task_id <> check_task_id),
  FOREIGN KEY (organization_id, project_id, user_id, result_task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, project_id, user_id, check_task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, project_id, user_id)
    REFERENCES project_memberships(organization_id, project_id, user_id),
  FOREIGN KEY (organization_id, project_id, user_id, chat_id)
    REFERENCES monitor_chats(organization_id, project_id, user_id, id) ON DELETE CASCADE,
  FOREIGN KEY (source_turn_id) REFERENCES monitor_chat_turns(id) ON DELETE CASCADE
);
CREATE INDEX monitor_follow_links_by_check ON monitor_follow_links (organization_id, project_id, user_id, check_task_id);
CREATE INDEX monitor_follow_links_by_result ON monitor_follow_links (organization_id, project_id, user_id, result_task_id);
CREATE INDEX monitor_follow_links_by_chat ON monitor_follow_links (organization_id, project_id, user_id, chat_id, until_at);

-- Per member, like the tasks it links (023): every read and write is in the member's own scope (hand-over, reminders,
-- the watch run), so unlike 037's reminders nothing writes for another member.
ALTER TABLE monitor_follow_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_follow_links FORCE ROW LEVEL SECURITY;
CREATE POLICY monitor_follow_links_owner ON monitor_follow_links USING (
  organization_id = NULLIF(current_setting('app.org', true), '')::uuid AND
  project_id = NULLIF(current_setting('app.project', true), '')::uuid AND
  user_id = current_setting('app.user', true));
