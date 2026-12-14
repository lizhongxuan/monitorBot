ALTER TABLE tickets ADD COLUMN recovery_reported_at timestamptz;
ALTER TABLE ticket_actions DROP CONSTRAINT ticket_actions_action_check;
ALTER TABLE ticket_actions ADD CONSTRAINT ticket_actions_action_check
  CHECK (action IN ('ACKNOWLEDGE', 'START', 'SILENCE', 'RESOLVE', 'REOPEN',
                    'COMMENT', 'REPORT_RECOVERY', 'RECHECK'));
