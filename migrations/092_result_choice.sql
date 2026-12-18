-- 飞轮第 4 版 R3 复核 P2-3：验收后被改过的结果，主人选用哪一份。
-- 告知时发现文件和验收时不一样（changed），这件就等主人定：用通过验收的那份（passed），还是用现在这份（current）。
-- 没选之前，任务列表写「验收后被改过」，这件算进等你决定（notice-reminders.ts pendingItems，挂在这件任务下，只算一次）。
-- 选了只记一次（choice 为空时才写），之后不改。
ALTER TABLE monitor_delivery_snapshots
  ADD COLUMN choice text CHECK (choice IN ('passed', 'current')),
  ADD COLUMN chosen_at timestamptz,
  ADD CONSTRAINT monitor_delivery_snapshots_choice_shape CHECK ((choice IS NULL) = (chosen_at IS NULL) AND (choice IS NULL OR changed));
