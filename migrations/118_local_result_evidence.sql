CREATE UNIQUE INDEX monitor_turn_member_ref ON monitor_chat_turns(organization_id,project_id,user_id,id);
-- Keep the owner's decision and the later observation separate. The original
-- report belongs to the exact conversation turn, not to every run of a version.
ALTER TABLE monitor_expert_outcomes ADD COLUMN report_turn_id uuid,
  ADD COLUMN observed_at timestamptz,
  ADD FOREIGN KEY (organization_id, project_id, user_id, report_turn_id)
    REFERENCES monitor_chat_turns (organization_id, project_id, user_id, id) ON DELETE CASCADE;

-- The binding records the explicitly maintained CSV and the version of the
-- output actually written, never a path from a model.
ALTER TABLE monitor_impact_links ADD COLUMN binding jsonb, ADD COLUMN output_file_id uuid,
  ADD FOREIGN KEY (organization_id,project_id,user_id,output_file_id)
    REFERENCES monitor_chat_files (organization_id,project_id,user_id,id) ON DELETE SET NULL (output_file_id);

CREATE INDEX monitor_pending_inbox ON monitor_inbox_items
  (organization_id,project_id,user_id,source_at,created_at,id) WHERE triage_status='pending';
