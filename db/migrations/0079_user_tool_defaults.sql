-- Owning component: operational-store (per-user first-party tool defaults; additive, idempotent).
-- The first-party tools (ids) ship in @magnet/api-contract (first-party-tools); a row here says
-- whether one tool is included in the user's NEW agents, overriding the built-in default.
-- Resetting a tool deletes its row. Platform API writes and reads the rows; existing agents are
-- never touched.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_tool_defaults') THEN
    CREATE ROLE platform_api_tool_defaults NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'platform_api_tool_defaults', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_api_tool_defaults TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS runtime.user_tool_defaults (
  user_id public.ulid NOT NULL,
  tool_id text NOT NULL CHECK (tool_id IN (
    'web_fetch', 'web_search', 'files', 'computer', 'routines'
  )),
  include_in_new_agents boolean NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, tool_id)
);

ALTER TABLE runtime.user_tool_defaults OWNER TO runtime_owner;
ALTER TABLE runtime.user_tool_defaults ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.user_tool_defaults FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.user_tool_defaults;
CREATE POLICY tenant_isolation ON runtime.user_tool_defaults
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT USAGE ON SCHEMA runtime TO platform_api_tool_defaults;
GRANT SELECT, INSERT, UPDATE, DELETE ON runtime.user_tool_defaults TO platform_api_tool_defaults;

-- Dev service role inherits the NOLOGIN role, only where it exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    GRANT platform_api_tool_defaults TO magnet_platform_api;
  END IF;
END
$$;
