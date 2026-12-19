-- L1a check: rows as release 547274f wrote them (no kind/status/quote columns yet), for two members of one project.
-- Run as the owner on a database migrated with 547274f's migrations (up to 092), before migration 101.
-- Organization 00000000-0000-4000-8000-000000000001, project 00000000-0000-4000-8000-000000000101 (the fixture's).

INSERT INTO monitor_preferences (organization_id, project_id, user_id, id, subject_project, topic, value, source, previous_value, created_at, updated_at) VALUES
  -- member A (fixture-admin): two name-like topics (the newer should be the one name), a life habit, a delivery format,
  -- a health item, a talk style, a work format with 药 in it, a project's own delivery format.
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'a0000000-0000-4000-8000-000000000001', '', '称呼', '称呼主人为「李老板」', 'chat', NULL, now() - interval '5 days', now() - interval '3 days'),
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'a0000000-0000-4000-8000-000000000002', '', '名字', '主人叫王总', 'chat', NULL, now() - interval '2 days', now() - interval '1 day'),
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'a0000000-0000-4000-8000-000000000003', '', '饮食偏好-香菜', '不吃香菜', 'chat', NULL, now() - interval '4 days', now() - interval '4 days'),
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'a0000000-0000-4000-8000-000000000004', '', '结果格式', '交付的结果都用 CSV 文件', 'settings', '结果都用 Excel', now() - interval '4 days', now() - interval '2 days'),
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'a0000000-0000-4000-8000-000000000005', '', '健康', '对花生过敏', 'chat', NULL, now() - interval '4 days', now() - interval '4 days'),
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'a0000000-0000-4000-8000-000000000006', '', '回复风格', '先说结论', 'chat', NULL, now() - interval '4 days', now() - interval '4 days'),
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'a0000000-0000-4000-8000-000000000007', '', '药品库存表格式', '药品库存表用 Excel，表头用中文', 'settings', NULL, now() - interval '4 days', now() - interval '4 days'),
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'a0000000-0000-4000-8000-000000000008', '甲项目', '报表', '报表用 Excel', 'settings', NULL, now() - interval '4 days', now() - interval '4 days'),
  -- member B (fixture-operator): one name, one format.
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-operator', 'b0000000-0000-4000-8000-000000000001', '', '称呼', '叫我小张', 'chat', NULL, now() - interval '4 days', now() - interval '4 days'),
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-operator', 'b0000000-0000-4000-8000-000000000002', '', '结果格式', '结果用 Excel', 'chat', NULL, now() - interval '4 days', now() - interval '4 days');

INSERT INTO audit_log (id, organization_id, project_id, user_id, action, object_type, object_id, outcome, details, occurred_at) VALUES
  -- the main Bot's save, with the owner's sentence in source (handlers.ts:551-552 at 547274f)
  ('c0000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'memory.preference.by_moni', 'preference', 'a0000000-0000-4000-8000-000000000001', 'SUCCEEDED',
    '{"source": "你叫我李老板"}', now() - interval '3 days'),
  ('c0000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-operator', 'memory.preference.by_moni', 'preference', 'b0000000-0000-4000-8000-000000000001', 'SUCCEEDED',
    '{"source": "以后叫我小张"}', now() - interval '3 days'),
  -- proxy answers' silent notices with the excerpt (proxy-answer.ts:93-94 at 547274f): a preference, a spec, a quote of two lines
  ('c0000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'notice.silent', 'task', 'd0000000-0000-4000-8000-000000000001', 'SUCCEEDED',
    jsonb_build_object('event', 'MONI_ANSWERED', 'version', 'v1', 'detail', E'问：要不要用 CSV？\n答：用 CSV。\n出处：偏好「结果格式」「结果格式：交付的结果都用 CSV 文件」'), now() - interval '2 days'),
  ('c0000000-0000-4000-8000-000000000004', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'notice.silent', 'task', 'd0000000-0000-4000-8000-000000000002', 'SUCCEEDED',
    jsonb_build_object('event', 'MONI_ANSWERED', 'version', 'v2', 'detail', E'问：重复的留哪条？\n答：留最新的。\n出处：你交代任务时的原话「重复的客户只留最新一条」'), now() - interval '2 days'),
  ('c0000000-0000-4000-8000-000000000005', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'notice.silent', 'task', 'd0000000-0000-4000-8000-000000000003', 'SUCCEEDED',
    jsonb_build_object('event', 'MONI_ANSWERED', 'version', 'v3', 'detail', E'问：表头？\n答：中文。\n出处：偏好「表头」「第一行说表头\n第二行说中文」'), now() - interval '2 days'),
  -- not a proxy answer: left as it is
  ('c0000000-0000-4000-8000-000000000006', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'notice.silent', 'task', 'd0000000-0000-4000-8000-000000000004', 'SUCCEEDED',
    jsonb_build_object('event', 'TASK_DONE', 'version', 'v4', 'detail', E'做完了\n出处：别的「不该动」'), now() - interval '2 days'),
  -- old save and revoke audits (preferences.ts:55, revoke.ts:410 at 547274f): topic and value in details; 101 does not touch these
  ('c0000000-0000-4000-8000-000000000007', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'memory.preference.created', 'preference', 'a0000000-0000-4000-8000-000000000003', 'SUCCEEDED',
    '{"topic": "饮食偏好-香菜", "project": ""}', now() - interval '4 days'),
  ('c0000000-0000-4000-8000-000000000008', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'revoke.applied', 'preference', 'a0000000-0000-4000-8000-000000000004', 'SUCCEEDED',
    '{"key": "preference:x:1", "before": {"topic": "结果格式", "value": "交付的结果都用 CSV 文件", "previousValue": "结果都用 Excel"}, "after": {"topic": "结果格式", "value": "结果都用 Excel"}}', now() - interval '1 day');
