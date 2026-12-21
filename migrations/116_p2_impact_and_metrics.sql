-- OPT-16, OPT-17, OPT-18: cascading impact graph across suggestions/copies/quotes/steps,
-- structured defect & fixed-input improvement evaluations.

CREATE TABLE monitor_impact_links (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  event_key text NOT NULL CHECK (char_length(event_key) BETWEEN 1 AND 160),
  fact_key text NOT NULL CHECK (char_length(fact_key) BETWEEN 1 AND 160),
  fact_value jsonb NOT NULL DEFAULT '{}'::jsonb,
  fact_version integer NOT NULL DEFAULT 1 CHECK (fact_version > 0),
  target_kind text NOT NULL CHECK (target_kind IN ('suggestion', 'maintained_copy', 'quote_case', 'waiting_step', 'delivered_original')),
  target_ref text NOT NULL CHECK (char_length(target_ref) BETWEEN 1 AND 240),
  writable boolean NOT NULL DEFAULT false,
  owner_override boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'current' CHECK (status IN ('current', 'needs_recheck', 'updated', 'draft_ready', 'frozen_original')),
  note text CHECK (note IS NULL OR char_length(note) <= 400),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id, id),
  UNIQUE (organization_id, project_id, user_id, event_key, fact_key, target_kind, target_ref)
);

CREATE TABLE monitor_defect_records (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  defect_key text NOT NULL CHECK (char_length(defect_key) BETWEEN 1 AND 160),
  category text NOT NULL CHECK (category IN ('system_omission', 'user_workaround', 'checker_regression')),
  occurrences integer NOT NULL DEFAULT 1 CHECK (occurrences > 0),
  repro_sample jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'suggested', 'adopted', 'declined', 'disabled', 'fixed')),
  scope_ref text NOT NULL DEFAULT '' CHECK (char_length(scope_ref) <= 200),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id, id),
  UNIQUE (organization_id, project_id, user_id, defect_key, scope_ref)
);

CREATE TABLE monitor_improvement_evals (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  candidate_ref text NOT NULL CHECK (char_length(candidate_ref) BETWEEN 1 AND 200),
  model_id text NOT NULL DEFAULT '',
  budget_cap integer NOT NULL DEFAULT 0,
  results jsonb NOT NULL DEFAULT '{}'::jsonb,
  verdict text NOT NULL CHECK (verdict IN ('pass', 'regressed', 'inconclusive')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id, id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'monitor_impact_links',
    'monitor_defect_records',
    'monitor_improvement_evals'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY owner ON %I USING (
      organization_id = NULLIF(current_setting(''app.org'', true), '''')::uuid AND
      project_id = NULLIF(current_setting(''app.project'', true), '''')::uuid AND
      user_id = current_setting(''app.user'', true))', t);
  END LOOP;
END $$;
