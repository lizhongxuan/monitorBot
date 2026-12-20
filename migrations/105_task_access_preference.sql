-- A preference can suppress optional requests, never grant access.
-- Rework keeps the revision. New requirements start with normal prompting.
ALTER TABLE monitor_task_revisions ADD COLUMN existing_access_only boolean NOT NULL DEFAULT false;
