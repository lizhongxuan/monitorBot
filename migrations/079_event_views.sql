-- Reading a notification is private to the member. It does not update the shared event or ticket.
CREATE TABLE monitor_event_views (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  event_id uuid NOT NULL,
  occurrence_count integer NOT NULL CHECK (occurrence_count > 0),
  viewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (organization_id, project_id, user_id, event_id),
  FOREIGN KEY (organization_id, project_id, user_id)
    REFERENCES project_memberships(organization_id, project_id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, project_id, event_id)
    REFERENCES monitor_events(organization_id, project_id, id) ON DELETE CASCADE
);
ALTER TABLE monitor_event_views ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_event_views FORCE ROW LEVEL SECURITY;
CREATE POLICY monitor_event_views_owner ON monitor_event_views USING (
  organization_id = NULLIF(current_setting('app.org', true), '')::uuid AND
  project_id = NULLIF(current_setting('app.project', true), '')::uuid AND
  user_id = current_setting('app.user', true)
);

-- A citation on a user's message is separate from the assistant's result references.
ALTER TABLE monitor_chat_turns ADD COLUMN quoted_event_id uuid,
  ADD CONSTRAINT monitor_chat_turns_quoted_event_fk FOREIGN KEY (organization_id, project_id, quoted_event_id)
    REFERENCES monitor_events(organization_id, project_id, id) ON DELETE SET NULL (quoted_event_id);
