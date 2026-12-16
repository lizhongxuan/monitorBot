-- Realbase retest2 P1-A (2026-12-17): the ④ pause flow (065) ends an open pause record with end_reason='superseded'
-- when the owner re-pauses an already-paused config (to change its deadline), and with end_reason='rolled_back'
-- when the status step fails and the just-written record is undone. Neither value was in the 065 CHECK, so
-- re-pausing or a failed pause raised a check-constraint violation surfaced as "服务内部错误". Broaden the CHECK to
-- admit both. 065 is a frozen migration, so this is added as a new one rather than edited in place.
ALTER TABLE monitor_config_pauses DROP CONSTRAINT monitor_config_pauses_end_reason_check;
ALTER TABLE monitor_config_pauses ADD CONSTRAINT monitor_config_pauses_end_reason_check
  CHECK (end_reason IN ('resumed', 'expired_resumed', 'expired_kept', 'already_running', 'superseded', 'rolled_back'));
