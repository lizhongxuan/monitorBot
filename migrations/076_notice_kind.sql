-- Design (通知回执 「通知」 column): what kind of notice this was. RISK_ALERT 风险告警 (a RISK verdict),
-- REVIEW_REMINDER 人工复核提醒 (a verdict the rule could not judge), RECOVERY 恢复通知 (the object came back).
ALTER TABLE notifications ADD COLUMN kind text NOT NULL DEFAULT 'RISK_ALERT'
  CHECK (kind IN ('RISK_ALERT','REVIEW_REMINDER','RECOVERY'));
-- Old rows: the summary already says which it was. R5 line S: a non-superuser owner only sees the rows of a
-- forced-RLS table after FORCE is lifted.
ALTER TABLE notifications NO FORCE ROW LEVEL SECURITY;
UPDATE notifications SET kind = CASE
  WHEN summary->>'notificationKind' = 'RECOVERY' OR summary->>'outcome' = 'PASS' THEN 'RECOVERY'
  WHEN summary->>'outcome' = 'UNKNOWN' THEN 'REVIEW_REMINDER'
  ELSE 'RISK_ALERT' END;
ALTER TABLE notifications FORCE ROW LEVEL SECURITY;
