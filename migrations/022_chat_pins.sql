-- Keep past destinations so moving the pin cannot move or duplicate an alert.
CREATE TABLE monitor_chat_pins (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id text NOT NULL,
  chat_id uuid NOT NULL,
  pinned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended_at timestamptz,
  PRIMARY KEY (organization_id, project_id, user_id, pinned_at),
  FOREIGN KEY (organization_id,project_id,user_id,chat_id)
    REFERENCES monitor_chats(organization_id,project_id,user_id,id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX monitor_chat_pin_active ON monitor_chat_pins(organization_id,project_id,user_id) WHERE ended_at IS NULL;
CREATE INDEX monitor_chat_pin_intervals ON monitor_chat_pins(chat_id,pinned_at);
CREATE INDEX monitor_chat_in_app ON notifications(organization_id,project_id,created_at DESC) WHERE channel='in-app';
ALTER TABLE monitor_chat_pins ENABLE ROW LEVEL SECURITY;
ALTER TABLE monitor_chat_pins FORCE ROW LEVEL SECURITY;
CREATE POLICY chat_pin_owner ON monitor_chat_pins USING (
  organization_id = NULLIF(current_setting('app.org',true),'')::uuid
  AND project_id = NULLIF(current_setting('app.project',true),'')::uuid
  AND user_id = current_setting('app.user',true)
);
