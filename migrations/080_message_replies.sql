-- A snapshot belongs to the replying turn and shares its member isolation and retention.
ALTER TABLE monitor_chat_turns ADD COLUMN reply_to jsonb;
