-- Fixture controls affect the next verification only, never the running collector.
ALTER TABLE connection_trials
  ADD COLUMN sample_mode text NOT NULL DEFAULT 'live' CHECK (sample_mode IN ('live','expired','missing')),
  ADD COLUMN sample_revision integer NOT NULL DEFAULT 0 CHECK (sample_revision >= 0);
