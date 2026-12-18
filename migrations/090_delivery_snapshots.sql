-- 飞轮第 4 版 R2c（设计 8.1「交付快照」）：告知结果那一刻核对到的产物。
-- 一次告知一行：任务的某一版、通过验收的那次尝试、告知方式（单件结果 task，或合并汇报 goal）。
-- files 记验收判过的每个文件：验收时的 sha256（accepted）和告知时文件夹里的 sha256（delivered，读不到为 null）。
-- changed：有任何一个文件和验收时不一样，结果就没按完成交（local-reminders.ts deliveryOf）。
-- kept：验收通过时留下的那份副本所在目录（acceptance.ts acceptedDir），主人从「打开」取回的就是它。
-- 同一版同一种告知只记第一次（之后的扫描不改写），对账按最早一行判交付文件身份。
CREATE TABLE monitor_delivery_snapshots (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  task_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  attempt integer NOT NULL CHECK (attempt > 0),
  told text NOT NULL CHECK (told IN ('task', 'goal')),
  files jsonb NOT NULL CHECK (jsonb_typeof(files) = 'array'),
  changed boolean NOT NULL,
  kept text NOT NULL CHECK (char_length(kept) BETWEEN 1 AND 1000),
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id, task_id, revision, told),
  FOREIGN KEY (organization_id, project_id, user_id, task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE
);

ALTER TABLE monitor_delivery_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_delivery_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY monitor_delivery_snapshots_owner ON monitor_delivery_snapshots USING (
  organization_id = NULLIF(current_setting('app.org', true), '')::uuid AND
  project_id = NULLIF(current_setting('app.project', true), '')::uuid AND
  user_id = current_setting('app.user', true));
