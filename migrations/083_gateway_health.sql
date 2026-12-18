-- Keep only a category and timestamps on the existing member-scoped binding.
ALTER TABLE monitor_native_bots
  ADD COLUMN gateway_failed_at timestamptz,
  ADD COLUMN gateway_failure text CHECK (gateway_failure IN ('注册失败','凭据已更换')),
  ADD COLUMN gateway_recovered_at timestamptz,
  ADD COLUMN gateway_turn_id uuid;
CREATE INDEX monitor_chat_unfinished ON monitor_chat_turns (organization_id,project_id,user_id,updated_at)
  WHERE status NOT IN ('READY','FAILED');
