-- Memory line L1 (docs/个人助理/MonitorBot记忆与学习设计方案.md §3, §5.2, §7): what the owner told moni stays in
-- monitor_preferences, with what kind it is, where it was said, whether it may leave the main Bot, and a forgotten state
-- that keeps the row 7 days (so 忘掉 can be put back) and is never read by any prompt.
ALTER TABLE monitor_preferences
  -- name: how to call the owner (one per member); preference: how things are done; focus: what the owner follows (≤5).
  ADD COLUMN kind text NOT NULL DEFAULT 'preference' CHECK (kind IN ('name', 'preference', 'focus')),
  -- candidate: counted from task records, not clicked yet (D4 B, L5); forgotten: kept 7 days, read by nothing.
  ADD COLUMN status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'candidate', 'forgotten')),
  -- The owner's own words, as said (≤300), in which chat and turn (§7); the words of the value it replaced.
  ADD COLUMN quote text CHECK (quote IS NULL OR char_length(btrim(quote)) BETWEEN 1 AND 300),
  ADD COLUMN chat_id uuid,
  ADD COLUMN turn_id uuid,
  ADD COLUMN previous_quote text CHECK (previous_quote IS NULL OR char_length(btrim(previous_quote)) BETWEEN 1 AND 300),
  -- Where it applies: 交付 (handed-over work carries it), 说话 (how moni talks; the default), 生活 (chat only).
  ADD COLUMN use text NOT NULL DEFAULT '说话' CHECK (use IN ('交付', '说话', '生活')),
  -- D6: a private item (health, family, money); never in a sub-Bot's brief or a proxy answer.
  ADD COLUMN sensitive boolean NOT NULL DEFAULT false,
  ADD COLUMN forgotten_at timestamptz,
  -- Last time it went into a prompt: an over-long owner card keeps the ones used last.
  ADD COLUMN used_at timestamptz,
  ADD CONSTRAINT monitor_preferences_forgotten_at CHECK ((status = 'forgotten') = (forgotten_at IS NOT NULL));

ALTER TABLE monitor_preferences DROP CONSTRAINT monitor_preferences_source_check,
  ADD CONSTRAINT monitor_preferences_source_check CHECK (source IN ('settings', 'chat', 'records'));

-- Existing rows: what they are about, by the words the L3 stub used (owner-memory.ts). R5 line S: the owner only sees
-- the rows of a forced-RLS table once FORCE is lifted.
ALTER TABLE monitor_preferences NO FORCE ROW LEVEL SECURITY;
UPDATE monitor_preferences SET
  use = CASE WHEN (topic || ' ' || value) ~ '(吃|喝|饮食|睡|运动|健身|作息)' THEN '生活'
    WHEN (topic || ' ' || value) ~* '(格式|文件|CSV|Excel|表格|表头|交付|结果|输出|产物|命名|目录|文件夹|语言|编码|模板)' THEN '交付'
    ELSE '说话' END,
  sensitive = (topic || ' ' || value) ~ '(过敏|病|药|怀孕|孩子.{0,4}学校|工资|收入|存款|欠款|贷款|体检|医院)';
-- One name per member: the newest of the name-like topics.
UPDATE monitor_preferences p SET kind = 'name' FROM (
  SELECT DISTINCT ON (organization_id, project_id, user_id) id FROM monitor_preferences
   WHERE topic ~ '(称呼|叫法|名字)' ORDER BY organization_id, project_id, user_id, updated_at DESC) n
 WHERE p.id = n.id;
ALTER TABLE monitor_preferences FORCE ROW LEVEL SECURITY;

-- One active value per topic and project; a forgotten or candidate row of the same topic may sit beside it.
DROP INDEX monitor_preferences_topic;
CREATE UNIQUE INDEX monitor_preferences_topic ON monitor_preferences (organization_id, project_id, user_id, subject_project, topic)
  WHERE status = 'active';
CREATE UNIQUE INDEX monitor_preferences_one_name ON monitor_preferences (organization_id, project_id, user_id)
  WHERE kind = 'name' AND status = 'active';
CREATE INDEX monitor_preferences_forgotten ON monitor_preferences (forgotten_at) WHERE status = 'forgotten';

-- §5.2: a turn that said something the owner had moni forget is masked for the planner while the item can still be
-- put back (owner-memory.ts forgottenTurns finds it by the item); the 7-day cleanup stamps it here before the item goes.
ALTER TABLE monitor_chat_turns ADD COLUMN forgotten_at timestamptz;

-- §5.2 / §7: the audit trail keeps ids and kinds, not the owner's words. The app role may only append to audit_log
-- (store/app-role.ts), so the rows written before this are cleaned here, once: the main Bot's saves lose their
-- `source` (the owner's sentence), and a proxy answer's silent notice keeps its source label without the excerpt.
ALTER TABLE audit_log NO FORCE ROW LEVEL SECURITY;
UPDATE audit_log SET details = details - 'source' WHERE action = 'memory.preference.by_moni' AND details ? 'source';
UPDATE audit_log SET details = jsonb_set(details, '{detail}', to_jsonb(regexp_replace(details->>'detail', '(\n出处：[^「\n]*)「.*$', '\1')))
 WHERE action = 'notice.silent' AND details->>'event' = 'MONI_ANSWERED' AND details->>'detail' ~ '\n出处：[^\n]*「';
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
