-- Shared service coordination metadata; contains no tenant records or API keys.
CREATE TABLE bot_api_attempts (
  id uuid PRIMARY KEY,
  bot_key text NOT NULL CHECK (length(bot_key) BETWEEN 1 AND 512),
  reserved_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX bot_api_attempts_window_idx ON bot_api_attempts (bot_key, reserved_at);
