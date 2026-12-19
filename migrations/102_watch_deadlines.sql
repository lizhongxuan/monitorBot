-- A deadline belongs to the owner's monitor, even if its optional result link is absent.
ALTER TABLE monitor_tasks
  ADD COLUMN watch_until timestamptz,
  ADD COLUMN watch_until_quote text,
  ADD CONSTRAINT watch_deadline_pair CHECK (
    (watch_until IS NULL AND watch_until_quote IS NULL) OR
    (kind = 'monitor' AND watch_until IS NOT NULL AND watch_until_quote IS NOT NULL AND length(watch_until_quote) BETWEEN 1 AND 240)
  );
