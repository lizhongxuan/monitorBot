-- L1a re-check: more release-547274f rows of the same kinds as old-rows.sql, for migration 101 (ec9c3ba).
-- Organization 00000000-0000-4000-8000-000000000001, project 00000000-0000-4000-8000-000000000101.
INSERT INTO monitor_preferences (organization_id, project_id, user_id, id, subject_project, topic, value, source, previous_value, created_at, updated_at) VALUES
  -- A: three name-like topics, three ways of saying the name; private items said in ways the list may not know; work formats
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'a1000000-0000-4000-8000-000000000001', '', '称呼', '称呼主人为「李老板」', 'chat', NULL, now() - interval '6 days', now() - interval '5 days'),
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'a1000000-0000-4000-8000-000000000002', '', '叫法', '叫我老李', 'chat', NULL, now() - interval '4 days', now() - interval '3 days'),
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'a1000000-0000-4000-8000-000000000003', '', '名字', '主人叫王总', 'chat', NULL, now() - interval '2 days', now() - interval '1 day'),
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'a1000000-0000-4000-8000-000000000004', '', '家里', '孩子在实验小学读书', 'chat', NULL, now() - interval '4 days', now() - interval '4 days'),
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'a1000000-0000-4000-8000-000000000005', '', '房贷', '每月房贷 8000', 'chat', NULL, now() - interval '4 days', now() - interval '4 days'),
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'a1000000-0000-4000-8000-000000000006', '', '家人', '我爸得了癌症，在做化疗', 'chat', NULL, now() - interval '4 days', now() - interval '4 days'),
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'a1000000-0000-4000-8000-000000000007', '', '医药报表', '医药行业的报表用 Excel', 'settings', NULL, now() - interval '4 days', now() - interval '4 days'),
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'a1000000-0000-4000-8000-000000000008', '', '药品库存表格式', '药品库存表用 Excel，表头用中文', 'settings', NULL, now() - interval '4 days', now() - interval '4 days'),
  -- C: one name said as 叫主人李老板
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-super-admin', 'c1000000-0000-4000-8000-000000000001', '', '称呼', '叫主人李老板', 'chat', NULL, now() - interval '4 days', now() - interval '4 days'),
  -- D: a name with curly quotes and an old value said as 叫我小陈
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-operator', 'd1000000-0000-4000-8000-000000000001', '', '称呼', '称呼我为“老陈”', 'chat', '叫我小陈', now() - interval '4 days', now() - interval '4 days'),
  -- E: a name, then a newer work format whose topic has 名字 in it
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-load-0001', 'e1000000-0000-4000-8000-000000000001', '', '称呼', '称呼主人为「赵总」', 'chat', NULL, now() - interval '3 days', now() - interval '2 days'),
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-load-0001', 'e1000000-0000-4000-8000-000000000002', '', '文件名字', '文件名字都加上日期', 'chat', NULL, now() - interval '1 hour', now() - interval '1 hour'),
  -- F: names said in other ways
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-load-0002', 'f1000000-0000-4000-8000-000000000001', '', '称呼', '希望被称为周老师', 'chat', NULL, now() - interval '4 days', now() - interval '4 days'),
  ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-load-0003', 'f1000000-0000-4000-8000-000000000002', '', '称呼', '以后就叫我李老板吧。', 'chat', NULL, now() - interval '4 days', now() - interval '4 days');

INSERT INTO audit_log (id, organization_id, project_id, user_id, action, object_type, object_id, outcome, details, occurred_at) VALUES
  ('c1000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'memory.preference.updated', 'preference', 'a1000000-0000-4000-8000-000000000003', 'SUCCEEDED',
    '{"topic": "名字", "project": ""}', now() - interval '1 day'),
  ('c1000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'memory.preference.deleted', 'preference', 'a1000000-0000-4000-8000-000000000099', 'SUCCEEDED',
    '{"topic": "饮食偏好-香菜"}', now() - interval '1 day'),
  ('c1000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'revoke.applied', 'preference', 'a1000000-0000-4000-8000-000000000003', 'SUCCEEDED',
    '{"key": "preference:a1:1", "before": {"topic": "名字", "value": "主人叫王总"}, "after": {"deleted": true}}', now() - interval '1 day'),
  ('c1000000-0000-4000-8000-000000000004', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'revoke.applied', 'combination', 'c1000000-0000-4000-8000-0000000000aa', 'SUCCEEDED',
    '{"key": "combination:x:1", "before": {"enabled": true}, "after": {"enabled": false}}', now() - interval '1 day'),
  ('c1000000-0000-4000-8000-000000000005', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'notice.silent', 'task', 'd1000000-0000-4000-8000-0000000000a1', 'SUCCEEDED',
    jsonb_build_object('event', 'MONI_ANSWERED', 'version', 'v1', 'detail', E'问：文件名？\n答：加日期。\n出处：偏好「文件名字」「文件名字：文件名字都加上日期」'), now() - interval '1 day'),
  ('c1000000-0000-4000-8000-000000000006', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'notice.silent', 'task', 'd1000000-0000-4000-8000-0000000000a2', 'SUCCEEDED',
    jsonb_build_object('event', 'MONI_ANSWERED', 'version', 'v2', 'detail', E'问：再返工吗？\n答：按现状结束。\n出处：以前的决定「返工用完」「按现状结束」'), now() - interval '1 day');
