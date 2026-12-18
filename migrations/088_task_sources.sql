-- Flywheel v4 P0-01 / P0-13 (placeholder number 087; round 2 renumbers it). Only adds.
--
-- monitor_task_sources: who said each part of a task revision's requirement. The spec text of 023 mixes the
-- owner's words with moni's replies (handoverSpec) and the change history (revisedSpec), so nothing can tell from it
-- whether a sentence was the owner's. Each row is one piece the server itself took from an authenticated place: a
-- main-session turn (owner's message, or moni's answer), a card answer, a task form, a correction of a proxy answer,
-- or a quoted snapshot. Only rows with speaker 'user' (and a 'proposal' the owner confirmed with a bare 「可以」)
-- may back a proxy answer or be shown as 用户原话. A revision lists the pieces it added; the requirement of
-- revision N is every row of revisions 1..N, minus what a later row supersedes.
CREATE TABLE monitor_task_sources (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  task_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  seq integer NOT NULL CHECK (seq BETWEEN 1 AND 200),
  source_kind text NOT NULL CHECK (source_kind IN
    ('chat_turn', 'card_answer', 'task_request', 'task_change', 'proxy_correction', 'quote', 'sub_bot_question')),
  -- The row the piece came from (a chat turn id, a confirmation id, a task request id, a proxy answer id).
  source_id text NOT NULL CHECK (char_length(source_id) BETWEEN 1 AND 300),
  -- Which version of it (a chat turn's version for moni's answer, '1' for words that never change).
  source_version text NOT NULL CHECK (char_length(source_version) BETWEEN 1 AND 100),
  speaker text NOT NULL CHECK (speaker IN ('user', 'assistant', 'sub_bot', 'unknown')),
  role text NOT NULL CHECK (role IN ('requirement', 'context', 'proposal', 'confirmation', 'quote')),
  -- task: only this task (everything said in a hand-over). Long-term preferences stay in monitor_preferences.
  scope text NOT NULL DEFAULT 'task' CHECK (scope IN ('task', 'project', 'global')),
  -- The business project (preferences' subject_project) the owner named for this task; '' = not confirmed.
  subject_project text NOT NULL DEFAULT '' CHECK (char_length(subject_project) <= 200),
  -- Same words, same key: a statement carried into a later revision is one requirement, not two.
  requirement_key text NOT NULL CHECK (char_length(requirement_key) BETWEEN 1 AND 100),
  -- "<source_kind>:<source_id>" of earlier pieces this one replaces (a correction replaces the proxy answer).
  supersedes text[] NOT NULL DEFAULT '{}',
  -- A bare 「可以」: "<source_kind>:<source_id>@<source_version>" of the one proposal it confirms.
  confirms text CHECK (confirms IS NULL OR char_length(confirms) <= 400),
  body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 20000),
  body_digest text NOT NULL CHECK (char_length(body_digest) = 64),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id, task_id, revision, seq),
  -- Same key and same body is a replay; same key and another body is refused (provenance.ts recordSources).
  UNIQUE (organization_id, project_id, user_id, task_id, revision, source_kind, source_id, speaker),
  FOREIGN KEY (organization_id, project_id, user_id, task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE,
  FOREIGN KEY (task_id, revision) REFERENCES monitor_task_revisions(task_id, revision) ON DELETE CASCADE
);

-- P0-13: a hand-over split into several items derives each item's request key from the whole parent key
-- (dispatch-keys.ts). The first split fixes which child key belongs to which (kind, ordinal); a retry of the same
-- parent reuses it, and the same parent with other content is refused.
CREATE TABLE monitor_dispatch_children (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  parent_request_id text NOT NULL CHECK (char_length(parent_request_id) BETWEEN 1 AND 300),
  item_kind text NOT NULL CHECK (item_kind IN ('task', 'monitor', 'demand')),
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 100),
  child_request_id text NOT NULL CHECK (char_length(child_request_id) BETWEEN 1 AND 120),
  payload_digest text NOT NULL CHECK (char_length(payload_digest) = 64),
  protocol text NOT NULL CHECK (protocol IN ('dispatch-v1')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id, parent_request_id, item_kind, ordinal),
  UNIQUE (organization_id, project_id, user_id, child_request_id),
  FOREIGN KEY (organization_id, project_id, user_id)
    REFERENCES project_memberships(organization_id, project_id, user_id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['monitor_task_sources', 'monitor_dispatch_children'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING (' ||
      'organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND ' ||
      'project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid AND ' ||
      'user_id = current_setting(''app.user'', true))', t || '_owner', t);
  END LOOP;
END $$;
