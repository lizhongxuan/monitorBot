-- Independent, short-lived decisions on messages received while work is in progress.
-- The chat turn already carries member isolation, request idempotency and retention.
ALTER TABLE monitor_chat_turns ADD COLUMN routing jsonb;
CREATE INDEX monitor_chat_routing_active ON monitor_chat_turns
  (organization_id, project_id, user_id, chat_id, seq)
  WHERE routing IS NOT NULL AND routing->>'state' <> 'done';
ALTER TABLE monitor_chat_turns ADD COLUMN superseded_by uuid;
