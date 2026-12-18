-- Flywheel v4 round 2 (R2b integration). Only adds; 085, 086 and 087 stay as they are.
--
-- 1. P0-13 on the routed path: a follow-up split into several items (assistant-actions.ts planWork) keeps its
--    follow:<turn id>:<i> keys (fixed length, so nothing is cut; task-runner.ts and local-reminders.ts know the prefix)
--    and fixes the split in monitor_dispatch_children like a main-session hand-over does, under its own protocol name,
--    so a retry reuses the keys and the reconciliation links each item back to its turn.
ALTER TABLE monitor_dispatch_children DROP CONSTRAINT monitor_dispatch_children_protocol_check;
ALTER TABLE monitor_dispatch_children ADD CONSTRAINT monitor_dispatch_children_protocol_check
  CHECK (protocol IN ('dispatch-v1', 'follow-v1'));

-- 2. P1-01 / design 5.3: what each real submission of a task attempt carried to the executor. One row per physical
--    submission (task, revision, attempt, seq), written in the transaction that crosses the send boundary:
--    thread_mode  the message was written for a new thread (fresh), the same thread with only the change (same), or a
--                 new thread that repeats the whole task (resume);
--    reason       why it was sent; level_fallback is the executor's resend at the default thinking level (same thread);
--    carry        new: the brief with its lessons is in this message; inherited: same thread, only the change was sent,
--                 so the earlier brief may still be in context (never counted as a new carry); none: no managed brief;
--    manifest     the lessons of the brief without their text (lessons.ts LessonManifest: id, versions, template,
--                 characters, clipped=false), never the task key line;
--    runtime      the Bot and model settings this submission asked for;
--    receipt_state submitted (boundary crossed, no answer yet: unknown), accepted / queued (the executor returned the
--                 message id), not_sent (failed after the boundary before anything was sent), unknown (sent, no id).
CREATE TABLE monitor_context_deliveries (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  task_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  -- monitor_tasks.attempt is 0 until a send takes its slot; a resend after a crash before that is attempt 0.
  attempt integer NOT NULL CHECK (attempt >= 0),
  submission_seq integer NOT NULL CHECK (submission_seq > 0),
  parent_seq integer CHECK (parent_seq IS NULL OR (parent_seq > 0 AND parent_seq < submission_seq)),
  holder_seq bigint NOT NULL,
  send_id text NOT NULL CHECK (char_length(send_id) BETWEEN 1 AND 200),
  thread_mode text NOT NULL CHECK (thread_mode IN ('fresh', 'same', 'resume')),
  reason text NOT NULL CHECK (reason IN ('dispatch', 'resume', 'revise', 'rework', 'answer', 'relay', 'retry', 'resend', 'level_fallback')),
  carry text NOT NULL CHECK (carry IN ('none', 'new', 'inherited')),
  manifest jsonb,
  runtime jsonb NOT NULL DEFAULT '{}'::jsonb,
  receipt_state text NOT NULL DEFAULT 'submitted' CHECK (receipt_state IN ('submitted', 'accepted', 'queued', 'not_sent', 'unknown')),
  message_ref text CHECK (message_ref IS NULL OR char_length(message_ref) BETWEEN 1 AND 200),
  assembled_at timestamptz NOT NULL,
  submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  receipt_at timestamptz,
  PRIMARY KEY (organization_id, project_id, user_id, task_id, revision, attempt, submission_seq),
  CHECK (carry = 'none' OR manifest IS NOT NULL),
  FOREIGN KEY (organization_id, project_id, user_id, task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE
);

ALTER TABLE monitor_context_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_context_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY monitor_context_deliveries_owner ON monitor_context_deliveries USING (
  organization_id = NULLIF(current_setting('app.org', true), '')::uuid AND
  project_id = NULLIF(current_setting('app.project', true), '')::uuid AND
  user_id = current_setting('app.user', true));
