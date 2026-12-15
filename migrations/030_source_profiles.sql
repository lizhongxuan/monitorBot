-- PA-09: what each source can actually do. NULL means "not declared"; the
-- application then treats push and backfill as unproven.
ALTER TABLE capabilities
  ADD COLUMN source_profile jsonb,
  ADD CONSTRAINT capabilities_source_profile_object
    CHECK (source_profile IS NULL OR jsonb_typeof(source_profile) = 'object');
