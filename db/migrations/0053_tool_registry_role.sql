DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tool_registry_service') THEN
    CREATE ROLE tool_registry_service NOLOGIN;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA tools TO tool_registry_service;
GRANT SELECT, INSERT, UPDATE ON tools.tool, tools.tool_version, tools.mcp_server
  TO tool_registry_service;
GRANT SELECT ON tools.oauth_connection TO tool_registry_service;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_tool_registry') THEN
    GRANT tool_registry_service TO magnet_tool_registry;
  END IF;
END
$$;
