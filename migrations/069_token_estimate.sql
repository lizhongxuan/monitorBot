-- Realbase P1-V3 / N7 (2026-12-16): the executor's usage ledger is written only when a turn ends, so within a
-- turn (and always under kiro, whose usage is 0) the token meter read stale and the budget never fired. The gateway
-- now falls back to a per-call estimate; this column marks a tool-call row whose thread_tokens came from that
-- estimate rather than the executor's real ledger, so the UI can label the number as approximate.
ALTER TABLE monitor_tool_calls ADD COLUMN tokens_estimated boolean NOT NULL DEFAULT false;
