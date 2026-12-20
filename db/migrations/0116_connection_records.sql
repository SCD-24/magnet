ALTER TABLE tools.oauth_connection ADD COLUMN IF NOT EXISTS name text;
ALTER TABLE tools.oauth_connection ADD COLUMN IF NOT EXISTS auth_kind text;
ALTER TABLE tools.oauth_connection ADD COLUMN IF NOT EXISTS host text;
ALTER TABLE tools.oauth_connection ADD COLUMN IF NOT EXISTS mcp_server_id text;
ALTER TABLE tools.oauth_connection ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE tools.oauth_connection DROP CONSTRAINT IF EXISTS oauth_connection_status_check;
ALTER TABLE tools.oauth_connection ADD CONSTRAINT oauth_connection_status_check
  CHECK (status IN ('active', 'revoked', 'needs_reconnect'));

GRANT INSERT, UPDATE ON tools.oauth_connection TO tool_registry_service;
