-- L1a second re-check: silent notices exactly as release 547274f wrote them (proxy-answer.ts:96, labels from :64-74):
-- 出处：<label>「<quote, up to 100>」, a decision's label being 以前的决定（<action>）. Migration 101 must leave the label as
-- 0c1132d writes it now (proxy-answer.ts:110, 出处：<label>) and drop the quote.
INSERT INTO audit_log (id, organization_id, project_id, user_id, action, object_type, object_id, outcome, details, occurred_at) VALUES
  ('c2000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'notice.silent', 'task', 'd2000000-0000-4000-8000-0000000000a1', 'SUCCEEDED',
    jsonb_build_object('event', 'MONI_ANSWERED', 'version', 'r1', 'detail', E'问：再返工吗？\n答：按现状结束。\n出处：以前的决定（返工用完）「返工用完：你连续 3 次选了「按现状结束」」'), now() - interval '1 day'),
  ('c2000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'notice.silent', 'task', 'd2000000-0000-4000-8000-0000000000a2', 'SUCCEEDED',
    jsonb_build_object('event', 'MONI_ANSWERED', 'version', 'r2', 'detail', E'问：要不要再试一次？\n答：不用。\n出处：以前的决定（重试失败的导出（格式=CSV））「重试失败的导出（格式=CSV）：你连续 3 次选了「不用」」'), now() - interval '1 day'),
  ('c2000000-0000-4000-8000-000000000003', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000101', 'fixture-admin', 'notice.silent', 'task', 'd2000000-0000-4000-8000-0000000000a3', 'SUCCEEDED',
    jsonb_build_object('event', 'MONI_ANSWERED', 'version', 'r3', 'detail', E'问：表头？\n答：中文。\n出处：偏好「表头」「表头：表头用中文」'), now() - interval '1 day');
