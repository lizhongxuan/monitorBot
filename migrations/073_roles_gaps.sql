-- Roles plan gaps (主Bot与子Bot职责设计方案 D2, 定法 20). Only adds; released migrations stay as they are.

-- D2: 例外研判 is its own task kind, triage.run, planned only onto a sub-Bot whose capability is triage.
-- The tasks opened before this kind existed are the ones an investigation points at.
ALTER TABLE monitor_tasks DROP CONSTRAINT monitor_tasks_kind_check;
ALTER TABLE monitor_tasks ADD CONSTRAINT monitor_tasks_kind_check CHECK (kind IN ('task', 'monitor', 'triage.run'));
-- R5 line S: a non-superuser owner only sees the rows of a forced-RLS table after FORCE is lifted.
ALTER TABLE monitor_tasks NO FORCE ROW LEVEL SECURITY;
ALTER TABLE monitor_event_investigations NO FORCE ROW LEVEL SECURITY;
UPDATE monitor_tasks t SET kind = 'triage.run'
  WHERE t.kind = 'task' AND EXISTS (SELECT 1 FROM monitor_event_investigations i WHERE i.organization_id = t.organization_id
    AND i.project_id = t.project_id AND i.user_id = t.user_id AND i.task_id = t.id);
ALTER TABLE monitor_event_investigations FORCE ROW LEVEL SECURITY;
ALTER TABLE monitor_tasks FORCE ROW LEVEL SECURITY;

-- 定法 20 stage 3b: after the plugin reads, the same ask stays open while the monitor draft waits for review
-- (stage draft), so 缺来源 -> 装好 -> 草稿审过 is one 等你决定 from start to end.
ALTER TABLE monitor_setting_asks DROP CONSTRAINT monitor_setting_asks_stage_check;
ALTER TABLE monitor_setting_asks ADD CONSTRAINT monitor_setting_asks_stage_check CHECK (stage IN ('ask', 'key', 'fail', 'draft', 'done'));

-- Roles review P2-1: a channel send goes out when the thing is told, not on the worker's 60 s sweep. Every table that
-- holds something told to the owner notifies monitor_channel_wake when its transaction commits; the worker listens and
-- runs the relay (server/monitor/channels.ts). One notice per statement; the payload is empty (no data leaves here).
CREATE FUNCTION monitor_channel_wake() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('monitor_channel_wake', '');
  RETURN NULL;
END $$;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['monitor_reminders', 'monitor_confirmations', 'monitor_setting_asks', 'gaps', 'rule_versions', 'collector_versions',
      'monitor_channel_sends'] LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT ON %I FOR EACH STATEMENT EXECUTE FUNCTION monitor_channel_wake()', t || '_channel_wake', t);
  END LOOP;
END $$;
