-- PA-08: explicit preferences and the owner's repeated decisions.
--
-- A preference is something the owner said once ("报表用 CSV"). It applies at
-- once and stays until the owner changes or deletes it.
--
-- A decision row is one explicit answer by the owner to one independent matter
-- (item_ref) of one decision pattern: the same project, action, key conditions
-- and impact, hashed into pattern_digest. Re-submitting the same matter updates
-- its one row, so it is only ever counted once. Delegated rows record what was
-- decided on the owner's behalf and the three rows it relied on; they never
-- count towards a streak. Forgetting a pattern deletes its rows, so nothing can
-- be rebuilt from them later.

CREATE TABLE monitor_preferences (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid PRIMARY KEY,
  -- The project it applies to; '' means every project.
  subject_project text NOT NULL DEFAULT '' CHECK (char_length(subject_project) <= 200),
  topic text NOT NULL CHECK (char_length(btrim(topic)) BETWEEN 1 AND 100),
  value text NOT NULL CHECK (char_length(btrim(value)) BETWEEN 1 AND 500),
  source text NOT NULL CHECK (source IN ('settings', 'chat')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX monitor_preferences_topic ON monitor_preferences (organization_id, project_id, user_id, subject_project, topic);

CREATE TABLE monitor_decisions (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid PRIMARY KEY,
  pattern_digest text NOT NULL CHECK (pattern_digest ~ '^[0-9a-f]{64}$'),
  -- {project, action, conditions, impact}; shown to the owner.
  pattern jsonb NOT NULL CHECK (jsonb_typeof(pattern) = 'object'),
  item_ref text NOT NULL CHECK (char_length(item_ref) BETWEEN 1 AND 200),
  -- The task the matter belonged to and its revision at the time; a later
  -- revision of that task voids the row.
  task_id uuid,
  task_revision integer CHECK (task_revision > 0),
  choice text NOT NULL CHECK (char_length(choice) BETWEEN 1 AND 200),
  source text NOT NULL CHECK (source IN ('user', 'delegated')),
  -- delegated: [{id, itemRef, choice, decidedAt}] x3, the decisions it followed.
  basis jsonb,
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((source = 'delegated') = (basis IS NOT NULL)),
  CHECK ((task_id IS NULL) = (task_revision IS NULL)),
  FOREIGN KEY (organization_id, project_id, user_id, task_id)
    REFERENCES monitor_tasks(organization_id, project_id, user_id, id) ON DELETE CASCADE
);
-- One counted answer per matter and pattern.
CREATE UNIQUE INDEX monitor_decisions_once ON monitor_decisions (organization_id, project_id, user_id, pattern_digest, item_ref)
  WHERE source = 'user';
CREATE INDEX monitor_decisions_pattern ON monitor_decisions (organization_id, project_id, user_id, pattern_digest, decided_at DESC);

ALTER TABLE monitor_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_preferences FORCE ROW LEVEL SECURITY;
CREATE POLICY monitor_preferences_owner ON monitor_preferences USING (
  organization_id = NULLIF(current_setting('app.org', true), '')::uuid AND
  project_id = NULLIF(current_setting('app.project', true), '')::uuid AND
  user_id = current_setting('app.user', true));

ALTER TABLE monitor_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_decisions FORCE ROW LEVEL SECURITY;
CREATE POLICY monitor_decisions_owner ON monitor_decisions USING (
  organization_id = NULLIF(current_setting('app.org', true), '')::uuid AND
  project_id = NULLIF(current_setting('app.project', true), '')::uuid AND
  user_id = current_setting('app.user', true));
