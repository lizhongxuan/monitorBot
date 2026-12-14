-- Never infer an authorization revision for a historical approval. Older
-- collectors keep running, but require fresh approval before explicit reuse.
ALTER TABLE collector_versions
  ADD COLUMN approved_capability_version integer CHECK (approved_capability_version > 0);

-- Keep private binding details server-side. Only project allowlisted fields
-- from reuse_snapshot into rule version listings.
ALTER TABLE rule_versions
  ADD COLUMN reuse_snapshot jsonb,
  ADD COLUMN reuse_verification jsonb;
