-- Owning component: operational-store (schema tools).
CREATE TABLE IF NOT EXISTS tools.tool (
  id text PRIMARY KEY,
  owner_id public.ulid,
  kind text CHECK (kind IN ('builtin', 'http', 'code', 'prompt', 'mcp')),
  version int,
  schema jsonb,
  risk_classes jsonb
);
ALTER TABLE tools.tool OWNER TO tools_owner;
ALTER TABLE tools.tool ENABLE ROW LEVEL SECURITY;
ALTER TABLE tools.tool FORCE ROW LEVEL SECURITY;
-- owner_id NULL = global catalogue, readable by everyone.
CREATE POLICY tenant_isolation ON tools.tool
  USING (owner_id IS NULL OR owner_id = current_setting('app.user_id', true));

CREATE TABLE IF NOT EXISTS tools.tool_version (
  tool_id text NOT NULL REFERENCES tools.tool (id),
  version int NOT NULL,
  user_id public.ulid,
  schema jsonb NOT NULL,
  risk_classes jsonb NOT NULL,
  lint_status text NOT NULL,
  redteam_status text NOT NULL,
  PRIMARY KEY (tool_id, version)
);
ALTER TABLE tools.tool_version OWNER TO tools_owner;
ALTER TABLE tools.tool_version ENABLE ROW LEVEL SECURITY;
ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tools.tool_version
  USING (user_id IS NULL OR user_id = current_setting('app.user_id', true));

CREATE TABLE IF NOT EXISTS tools.mcp_server (
  id text PRIMARY KEY,
  owner_id public.ulid NOT NULL,
  url text NOT NULL,
  auth_method text,
  pinned_tools jsonb,
  status text
);
ALTER TABLE tools.mcp_server OWNER TO tools_owner;
ALTER TABLE tools.mcp_server ENABLE ROW LEVEL SECURITY;
ALTER TABLE tools.mcp_server FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tools.mcp_server
  USING (owner_id = current_setting('app.user_id', true));

CREATE TABLE IF NOT EXISTS tools.oauth_connection (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  provider text NOT NULL,
  scopes text[] NOT NULL,
  vault_ref text NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'revoked'))
);
ALTER TABLE tools.oauth_connection OWNER TO tools_owner;
ALTER TABLE tools.oauth_connection ENABLE ROW LEVEL SECURITY;
ALTER TABLE tools.oauth_connection FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tools.oauth_connection
  USING (user_id = current_setting('app.user_id', true));
