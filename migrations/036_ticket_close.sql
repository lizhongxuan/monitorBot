-- PA-14 (line B2): a person can close a ticket that did not recover (for example a
-- false alarm). It is recorded as CLOSE, never as RESOLVE, so it does not read as recovered.
ALTER TABLE ticket_actions DROP CONSTRAINT ticket_actions_action_check;
ALTER TABLE ticket_actions ADD CONSTRAINT ticket_actions_action_check
  CHECK (action IN ('ACKNOWLEDGE', 'START', 'SILENCE', 'RESOLVE', 'REOPEN',
                    'COMMENT', 'REPORT_RECOVERY', 'RECHECK', 'CLOSE'));
