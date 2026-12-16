-- D4 权力边界 + D5 撤回（主Bot与子Bot职责设计方案 §5：067_ask.sql）.
-- D4 needs no table: classifyChange() replays stored source events.
-- D5: a preference keeps the value before its last change, so "不对" can put it back.
ALTER TABLE monitor_preferences ADD COLUMN IF NOT EXISTS previous_value text
  CHECK (previous_value IS NULL OR char_length(btrim(previous_value)) BETWEEN 1 AND 500);

-- One revoke card per "不对". Only one OPEN card per member at a time: a new one supersedes it.
CREATE TABLE monitor_revoke_cards (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid PRIMARY KEY,
  chat_id uuid NOT NULL,
  -- The chat turn the card belongs to.
  turn_id uuid NOT NULL,
  -- The change keys listed when the card was made (at most 6: the newest 5 + the one clicked).
  keys text[] NOT NULL CHECK (cardinality(keys) BETWEEN 1 AND 6),
  picked text,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'REVOKED', 'DECLINED', 'SUPERSEDED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz
);
CREATE UNIQUE INDEX monitor_revoke_cards_one_open ON monitor_revoke_cards (organization_id, project_id, user_id) WHERE status = 'OPEN';
CREATE INDEX monitor_revoke_cards_chat ON monitor_revoke_cards (organization_id, project_id, user_id, chat_id, created_at);

-- Every revoke and its restore. A change is revoked at most once (定法 13).
CREATE TABLE monitor_revocations (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid PRIMARY KEY,
  card_id uuid REFERENCES monitor_revoke_cards(id) ON DELETE SET NULL,
  object_type text NOT NULL CHECK (object_type IN ('preference', 'combination')),
  object_id text NOT NULL CHECK (char_length(object_id) BETWEEN 1 AND 200),
  change_key text NOT NULL CHECK (char_length(change_key) BETWEEN 1 AND 300),
  what text NOT NULL CHECK (char_length(what) BETWEEN 1 AND 300),
  -- What the object was before the revoke and what the revoke put back.
  before_value jsonb NOT NULL,
  after_value jsonb NOT NULL,
  -- D4 class of the revoke; alert.criteria.change needed the owner's confirmation.
  change_class text NOT NULL CHECK (change_class IN ('result_preserving', 'alert.criteria.change')),
  status text NOT NULL DEFAULT 'REVOKED' CHECK (status IN ('REVOKED', 'RESTORED')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  restored_at timestamptz
);
CREATE UNIQUE INDEX monitor_revocations_change ON monitor_revocations (organization_id, project_id, user_id, change_key);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['monitor_revoke_cards', 'monitor_revocations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (' ||
      'organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND ' ||
      'project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid AND ' ||
      'user_id = current_setting(''app.user'', true))', t || '_owner', t);
  END LOOP;
END $$;
