-- D8 说着改设置 + D9 数据来源插件（含通知渠道）+ D10「我的设置」（主Bot与子Bot职责设计方案 §5; the plan's 069 was taken,
-- 073 is the next free number after release's 070_pause_end_reason and this branch's 071/072). Only adds; released migrations stay as they are. Every table is per member, with RLS.

-- D8: one row per member and setting key. The server's own table (server/monitor/settings.ts) says which keys exist,
-- their range and default (the env vars are now the default and the upper limit). No row = the default.
CREATE TABLE monitor_settings (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  key text NOT NULL CHECK (key ~ '^(patrol\.interval_seconds|notice\.quiet_hours|model\.daily_limit|task\.daily_limit|triage\.per_rule_day|monitor\.cadence_seconds:[0-9a-f-]{36})$'),
  value jsonb NOT NULL,
  -- The value before the last change; NULL = it was the default.
  previous_value jsonb,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  -- owner: the owner changed it (page or own words); moni: moni changed it on the owner's words; agreed: the owner approved moni's card.
  changed_by text NOT NULL CHECK (changed_by IN ('owner', 'moni', 'agreed')),
  source_words text CHECK (source_words IS NULL OR char_length(source_words) BETWEEN 1 AND 300),
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id, key)
);

-- D9: a plugin is a manifest (configuration only, never code). kind source reads data, channel sends notices.
CREATE TABLE monitor_plugins (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id text NOT NULL CHECK (id ~ '^[a-z][a-z0-9_-]{1,39}$'),
  kind text NOT NULL CHECK (kind IN ('source', 'channel')),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  version integer NOT NULL CHECK (version > 0),
  manifest jsonb NOT NULL,
  manifest_hash text NOT NULL CHECK (manifest_hash ~ '^[0-9a-f]{64}$'),
  -- The manifest before the last upgrade (D5: 退回上一版).
  previous_version jsonb,
  status text NOT NULL DEFAULT 'TRIAL' CHECK (status IN ('TRIAL', 'ACTIVE', 'DISABLED')),
  -- Why it is in TRIAL (the trial read's failure), in plain words.
  status_reason text CHECK (status_reason IS NULL OR char_length(status_reason) <= 300),
  -- The hash the owner last approved with this key (定法 19: re-enabling an unchanged plugin needs no card).
  approved_hash text,
  credential_ref text CHECK (credential_ref IS NULL OR char_length(credential_ref) BETWEEN 1 AND 200),
  installed_by text NOT NULL CHECK (installed_by IN ('owner', 'agreed')),
  installed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_read_at timestamptz,
  -- The capability a source plugin registered (its data source in the catalog).
  capability_id uuid,
  -- Since when it is on (set each time it becomes ACTIVE): a channel gets only what was told after it (no catch-up).
  active_since timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id, id)
);
CREATE FUNCTION monitor_plugins_active_since() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'ACTIVE' AND OLD.status IS DISTINCT FROM 'ACTIVE' THEN NEW.active_since := clock_timestamp(); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER monitor_plugins_active_since BEFORE UPDATE OF status ON monitor_plugins
  FOR EACH ROW EXECUTE FUNCTION monitor_plugins_active_since();

-- D9: the keys a plugin needs, filled in the owner's browser. Sealed with the server secret (AES-256-GCM); never
-- returned to a page or a Bot. One row per plugin and key name.
CREATE TABLE monitor_plugin_credentials (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  plugin_id text NOT NULL,
  name text NOT NULL CHECK (name ~ '^[A-Z][A-Z0-9_]{1,63}$'),
  sealed text NOT NULL CHECK (char_length(sealed) BETWEEN 1 AND 8000),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id, plugin_id, name),
  FOREIGN KEY (organization_id, project_id, user_id, plugin_id) REFERENCES monitor_plugins (organization_id, project_id, user_id, id) ON DELETE CASCADE
);

-- D10: the one tool switch, 不让 moni 用. A row = the tool is off for this member, moni and every sub-Bot it sends.
CREATE TABLE monitor_tool_prefs (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  tool text NOT NULL CHECK (tool ~ '^[a-z][a-z0-9_]{1,47}$'),
  off_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  off_by text NOT NULL CHECK (off_by IN ('owner', 'moni')),
  source_words text CHECK (source_words IS NULL OR char_length(source_words) BETWEEN 1 AND 300),
  PRIMARY KEY (organization_id, project_id, user_id, tool)
);

-- D10 + D5: every change to a setting, a plugin or a tool switch, newest last. 「我的设置」 shows who, when and the
-- owner's words from here; the revoke card lists an object's last change that is still in effect (定法 15).
CREATE TABLE monitor_setting_changes (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid PRIMARY KEY,
  object_type text NOT NULL CHECK (object_type IN ('setting', 'plugin', 'tool')),
  object_key text NOT NULL CHECK (char_length(object_key) BETWEEN 1 AND 100),
  what text NOT NULL CHECK (char_length(what) BETWEEN 1 AND 300),
  before_value jsonb NOT NULL,
  after_value jsonb NOT NULL,
  changed_by text NOT NULL CHECK (changed_by IN ('owner', 'moni', 'agreed')),
  source_words text CHECK (source_words IS NULL OR char_length(source_words) BETWEEN 1 AND 300),
  -- 定法 16: what taking it back would change (alert.criteria.change, notify.recipients.change, access.widen,
  -- budget.raise), as the server computed it; empty = nothing the owner must approve.
  categories text[] NOT NULL DEFAULT '{}',
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX monitor_setting_changes_object ON monitor_setting_changes (organization_id, project_id, user_id, object_type, object_key, created_at DESC);

-- D8/D9/D10: moni's own asks that wait on the owner (等你决定 · moni 要你定的, or 监控 for a missing source):
-- raise a spending limit, install / upgrade a plugin, add / re-enable a channel, disable a plugin that monitors use,
-- a check cadence past the source's freshness, a task stopped on a tool that is off. One ask is one thing from start
-- to end (定法 20): its stage and title change, it is never replaced by a new one.
CREATE TABLE monitor_setting_asks (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('budget.raise', 'plugin.install', 'plugin.upgrade', 'channel.add', 'channel.enable', 'plugin.disable', 'cadence.change', 'tool.blocked')),
  object_key text NOT NULL CHECK (char_length(object_key) BETWEEN 1 AND 100),
  categories text[] NOT NULL DEFAULT '{}',
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  payload jsonb NOT NULL DEFAULT '{}',
  source_words text CHECK (source_words IS NULL OR char_length(source_words) BETWEEN 1 AND 300),
  -- plugin.install: ask -> key -> fail | done (定法 20); others: ask -> done.
  stage text NOT NULL DEFAULT 'ask' CHECK (stage IN ('ask', 'key', 'fail', 'done')),
  reason text CHECK (reason IS NULL OR char_length(reason) <= 300),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'APPROVED', 'DECLINED', 'SUPERSEDED')),
  gap_id uuid,
  task_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz
);
CREATE UNIQUE INDEX monitor_setting_asks_one_open ON monitor_setting_asks (organization_id, project_id, user_id, kind, object_key) WHERE status = 'OPEN';

-- 定法 18: a NOTICE told during quiet hours shows at once but does not sound (the 静音 mark) and is never sent to a channel.
ALTER TABLE monitor_reminders ADD COLUMN quiet boolean NOT NULL DEFAULT false;
-- D8-D10 one-line notices name a setting, a plugin or a tool.
ALTER TABLE monitor_reminders DROP CONSTRAINT monitor_reminders_target_type_check;
ALTER TABLE monitor_reminders ADD CONSTRAINT monitor_reminders_target_type_check
  CHECK (target_type IN ('rule', 'collector', 'task', 'event', 'bot', 'chat', 'setting', 'plugin', 'tool'));

-- D9: the channel outbox, written by the server's own notice path only (a sub-Bot has no route to it, red line 4).
-- One row per told thing and channel; a quiet-hours notice is SKIPPED_QUIET at once and never sent later (定法 18).
CREATE TABLE monitor_channel_sends (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid PRIMARY KEY,
  plugin_id text NOT NULL,
  ref text NOT NULL CHECK (char_length(ref) BETWEEN 1 AND 200),
  -- alert and decision go out in quiet hours too; notice and result (D1 告知档) do not (定法 18).
  tier text NOT NULL CHECK (tier IN ('alert', 'decision', 'notice', 'result', 'test')),
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
  body text NOT NULL DEFAULT '' CHECK (char_length(body) <= 2000),
  outcome text NOT NULL CHECK (outcome IN ('PENDING', 'SENT', 'FAILED', 'SKIPPED_QUIET')),
  detail text CHECK (detail IS NULL OR char_length(detail) <= 300),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  sent_at timestamptz,
  UNIQUE (organization_id, project_id, user_id, plugin_id, ref)
);

-- D5: settings, plugins and tool switches are revocable.
ALTER TABLE monitor_revocations DROP CONSTRAINT monitor_revocations_object_type_check;
ALTER TABLE monitor_revocations ADD CONSTRAINT monitor_revocations_object_type_check
  CHECK (object_type IN ('preference', 'combination', 'lesson', 'proxy', 'setting', 'plugin', 'tool', 'bot'));
-- 定法 16: a revoke of a channel changes where notices go, not alert results.
ALTER TABLE monitor_revocations DROP CONSTRAINT monitor_revocations_change_class_check;
ALTER TABLE monitor_revocations ADD CONSTRAINT monitor_revocations_change_class_check
  CHECK (change_class IN ('result_preserving', 'alert.criteria.change', 'notify.recipients.change', 'access.widen', 'budget.raise'));

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['monitor_settings', 'monitor_plugins', 'monitor_plugin_credentials', 'monitor_tool_prefs',
      'monitor_setting_changes', 'monitor_setting_asks', 'monitor_channel_sends'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (' ||
      'organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND ' ||
      'project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid AND ' ||
      'user_id = current_setting(''app.user'', true))', t || '_owner', t);
  END LOOP;
END $$;
