ALTER TABLE tools.mcp_server ADD COLUMN IF NOT EXISTS prefix text
  CONSTRAINT mcp_server_prefix_format CHECK (prefix ~ '^[a-z][a-z0-9_]{0,23}$');
ALTER TABLE tools.mcp_server ADD COLUMN IF NOT EXISTS credential_handle text;
ALTER TABLE tools.mcp_server ADD COLUMN IF NOT EXISTS name text;

CREATE UNIQUE INDEX IF NOT EXISTS mcp_server_active_prefix_key
  ON tools.mcp_server (owner_id, prefix) WHERE status = 'active';
