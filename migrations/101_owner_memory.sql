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
  -- D6: the same list as preferences.ts PRIVATE (health, family, money; work words like 药品 or 收入 only said of the owner).
  sensitive = (topic || ' ' || value) ~ ('过敏|生病|病了|病情|病史|患有|确诊|糖尿病|高血压|心脏病|抑郁症|焦虑症|怀孕|孕期|体检|住院|手术|看病|就医|吃药|服药|处方药|在吃.{0,6}药'
    || '|(?:孩子|儿子|女儿|小孩|宝宝|老婆|老公|妻子|丈夫|爱人|父母|爸妈|爸爸|妈妈).{0,8}(?:学校|小学|中学|初中|高中|幼儿园|大学|年级|班|成绩|老师|生日|医院)'
    || '|离婚|婚姻|分居|家暴'
    || '|房贷|车贷|月供|(?:我|我们家|家里)(?:的)?.{0,2}(?:工资|薪水|月薪|年薪|收入|奖金|存款|积蓄|贷款|欠款|欠债|负债|借款|余额)');

-- A name as it was said, by the same two patterns as preferences.ts nameOf: 李老板 of 称呼主人为「李老板」 or 叫主人李老板,
-- 王总 of 主人叫王总.
CREATE FUNCTION pg_temp.name_of(v text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(nullif(btrim(coalesce(substring(btrim(v) from '[「“"『]([^」”"』]+)[」”"』]'),
    regexp_replace(regexp_replace(btrim(v),
      '^(?:请|以后|今后|往后)?(?:都|就)?(?:(?:称呼|叫|喊)(?:主人|用户|我|您)?(?:为|作|做)?|(?:主人|用户|我|您)(?:的)?(?:称呼|名字)?(?:就)?(?:是|为|叫)?|(?:称呼|名字)(?:是|为)?)[:：[:space:]]*', ''),
      '(?:吧|就行|就好|就可以)?[。．.!！~～[:space:]]*$', ''))), ''), btrim(v))
$$;
-- One name per member (L1a re-check §1): the newest of the name-like topics is the name. The older ones are names too,
-- forgotten now (7 days to put back, like any forget), and the one just before it goes into its previous_value when that
-- is empty: no second name stays active, and none is dropped unseen.
WITH named AS (
  SELECT id, organization_id, project_id, user_id, value,
         row_number() OVER (PARTITION BY organization_id, project_id, user_id ORDER BY updated_at DESC, id DESC) AS n
    FROM monitor_preferences WHERE topic ~ '(称呼|叫法|名字)')
UPDATE monitor_preferences p SET kind = 'name', value = pg_temp.name_of(p.value),
    previous_value = CASE WHEN n.n = 1 THEN coalesce(pg_temp.name_of(p.previous_value), pg_temp.name_of(o.value)) ELSE pg_temp.name_of(p.previous_value) END,
    status = CASE WHEN n.n = 1 THEN 'active' ELSE 'forgotten' END,
    forgotten_at = CASE WHEN n.n = 1 THEN NULL ELSE clock_timestamp() END
  FROM named n LEFT JOIN named o ON o.organization_id = n.organization_id AND o.project_id = n.project_id AND o.user_id = n.user_id AND o.n = 2
 WHERE p.id = n.id;
DROP FUNCTION pg_temp.name_of(text);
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

-- §5.2 / §7: the audit trail keeps ids and kinds, not the owner's words or values. The app role may only append to
-- audit_log (store/app-role.ts), so the rows written before this are cleaned here, once: the main Bot's saves lose their
-- `source` (the owner's sentence); a preference's save, change, delete and revoke lose its topic and value; a proxy
-- answer's silent notice keeps its source label (偏好「结果格式」, as new ones write it) without the excerpt.
ALTER TABLE audit_log NO FORCE ROW LEVEL SECURITY;
UPDATE audit_log SET details = details - 'source' WHERE action = 'memory.preference.by_moni' AND details ? 'source';
UPDATE audit_log SET details = details - 'topic' - 'value'
 WHERE action IN ('memory.preference.created', 'memory.preference.updated', 'memory.preference.deleted') AND (details ? 'topic' OR details ? 'value');
UPDATE audit_log SET details = details - 'before' - 'after'
 WHERE action = 'revoke.applied' AND object_type = 'preference' AND (details ? 'before' OR details ? 'after');
UPDATE audit_log SET details = jsonb_set(details, '{detail}', to_jsonb(regexp_replace(details->>'detail', '(\n出处：偏好「[^」\n]*」)「.*$', '\1')))
 WHERE action = 'notice.silent' AND details->>'event' = 'MONI_ANSWERED' AND details->>'detail' ~ '\n出处：偏好「[^」\n]*」「';
UPDATE audit_log SET details = jsonb_set(details, '{detail}', to_jsonb(regexp_replace(details->>'detail', '(\n出处：[^「\n]*)「.*$', '\1')))
 WHERE action = 'notice.silent' AND details->>'event' = 'MONI_ANSWERED' AND details->>'detail' ~ '\n出处：[^「\n]*「'
   AND details->>'detail' !~ '\n出处：偏好「';
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
