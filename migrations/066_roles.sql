-- Roles plan (docs/个人助理/主Bot与子Bot职责设计方案.md), 066. Only adds columns and indexes; released
-- migrations stay as they are. The NOTICE reminder kind itself was added by 065.

-- D1 一行告知: a NOTICE names the thing it is about (rule, collector, task, event, sub-Bot, chat), so the
-- line links to it. Notices about the same thing within 10 seconds are merged into one row: merged_count
-- says how many it stands for ("替你答了 N 个问题").
ALTER TABLE monitor_reminders
  ADD COLUMN target_type text CHECK (target_type IN ('rule', 'collector', 'task', 'event', 'bot', 'chat')),
  ADD COLUMN target_id text CHECK (char_length(target_id) BETWEEN 1 AND 100),
  ADD COLUMN notice_event text CHECK (char_length(notice_event) BETWEEN 1 AND 40),
  ADD COLUMN merged_count integer NOT NULL DEFAULT 1 CHECK (merged_count > 0),
  ADD CONSTRAINT monitor_reminders_target_pair CHECK ((target_type IS NULL) = (target_id IS NULL));

-- The 10-second merge looks up the newest notice about one thing.
CREATE INDEX monitor_reminders_notice_target ON monitor_reminders
  (organization_id, project_id, user_id, target_type, target_id, notice_event, created_at DESC) WHERE kind = 'NOTICE';
