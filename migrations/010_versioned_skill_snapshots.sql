ALTER TABLE capabilities
  ADD COLUMN skill_content text NOT NULL DEFAULT ''
    CHECK (char_length(skill_content) <= 4000)
    CHECK (source_type = 'SKILL' OR skill_content = '');

ALTER TABLE rule_versions
  ADD COLUMN skill_snapshot jsonb;

ALTER TABLE rule_versions
  ADD CONSTRAINT rule_versions_skill_snapshot_ref_check
  CHECK (skill_snapshot IS NULL OR skill_ref IS NOT NULL);
