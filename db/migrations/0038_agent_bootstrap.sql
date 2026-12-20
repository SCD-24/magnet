DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_bootstrap') THEN
    CREATE ROLE platform_api_bootstrap NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'platform_api_bootstrap', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_api_bootstrap TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS runtime.agent_bootstrap (
  user_id public.ulid PRIMARY KEY,
  agent_id public.ulid,
  ran_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE runtime.agent_bootstrap OWNER TO runtime_owner;
ALTER TABLE runtime.agent_bootstrap ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.agent_bootstrap FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.agent_bootstrap;
CREATE POLICY tenant_isolation ON runtime.agent_bootstrap
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT USAGE ON SCHEMA runtime TO platform_api_bootstrap;
GRANT SELECT, INSERT ON runtime.agent_bootstrap TO platform_api_bootstrap;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    GRANT platform_api_bootstrap TO magnet_platform_api;
  END IF;
END
$$;
