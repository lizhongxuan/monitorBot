-- One deliberately narrow operation per member. Observation ends on first verified new merge.
-- A signed-in owner's click is still required on every replay. No background execution path.
CREATE TABLE monitor_merge_demo (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, user_id text NOT NULL, chat_id uuid NOT NULL,
  session_id uuid NOT NULL DEFAULT gen_random_uuid(), revision integer NOT NULL DEFAULT 0 CHECK (revision>=0),
  state text NOT NULL DEFAULT 'off' CHECK (state IN ('off','observing','draft','unsafe')),
  started_at timestamptz, observe_until timestamptz,
  evidence_ids uuid[], options jsonb, trial jsonb, result_id uuid,
  PRIMARY KEY (organization_id,project_id,user_id,chat_id),
  FOREIGN KEY (organization_id,project_id,user_id,chat_id) REFERENCES monitor_chats(organization_id,project_id,user_id,id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id,project_id,user_id,result_id) REFERENCES monitor_chat_files,
  CHECK ((state='observing')=(started_at IS NOT NULL AND observe_until IS NOT NULL)),
  CHECK ((state='draft')=(options IS NOT NULL AND evidence_ids IS NOT NULL)),
  CHECK (state='draft' OR (trial IS NULL AND result_id IS NULL)),
  CHECK (evidence_ids IS NULL OR cardinality(evidence_ids) BETWEEN 1 AND 2)
);
ALTER TABLE monitor_merge_demo ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_merge_demo FORCE ROW LEVEL SECURITY;
CREATE POLICY owner ON monitor_merge_demo USING (
  organization_id = NULLIF(current_setting('app.org', true), '')::uuid AND
  project_id = NULLIF(current_setting('app.project', true), '')::uuid AND
  user_id = current_setting('app.user', true));

-- Receipts survive stopping the rule. Catalog classification and read-back depend
-- on these receipts, never a filename or client-chosen request key.
CREATE TABLE monitor_merge_results (
  organization_id uuid NOT NULL, project_id uuid NOT NULL, user_id text NOT NULL, file_id uuid NOT NULL,
  session_id uuid NOT NULL, revision integer NOT NULL CHECK (revision>0),
  output_digest text NOT NULL CHECK (length(output_digest)=64),
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id,project_id,user_id,file_id),
  UNIQUE (organization_id,project_id,user_id,session_id,revision),
  FOREIGN KEY (organization_id,project_id,user_id,file_id) REFERENCES monitor_chat_files ON DELETE CASCADE
);
ALTER TABLE monitor_merge_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_merge_results FORCE ROW LEVEL SECURITY;
CREATE POLICY owner ON monitor_merge_results USING (
  organization_id = NULLIF(current_setting('app.org', true), '')::uuid AND
  project_id = NULLIF(current_setting('app.project', true), '')::uuid AND
  user_id = current_setting('app.user', true));
