-- NULL identifies a profile saved by the former combined identity/style editor.
-- Keep its original content untouched until the owner saves a setting.
ALTER TABLE monitor_bot_settings ADD COLUMN identity_doc text
  CHECK (char_length(identity_doc) <= 300);
