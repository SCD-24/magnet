-- Owning component: operational-store (first-agent bootstrap marker; additive, idempotent).
-- One row per user once platform-api has run the first-agent bootstrap for them (it created the
-- user's Assistant, or found they already had agents). The row is the "do not run again" fact: it
-- survives the user deleting every agent, so the Assistant is never re-created. agent_id is NULL
-- when the user already had agents and nothing was created.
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

-- Append-only for the service: it reads the marker and writes it once.
GRANT USAGE ON SCHEMA runtime TO platform_api_bootstrap;
GRANT SELECT, INSERT ON runtime.agent_bootstrap TO platform_api_bootstrap;

-- Dev service role inherits the NOLOGIN role, only where it exists (also covers existing volumes,
-- since every migration runs once per database).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    GRANT platform_api_bootstrap TO magnet_platform_api;
  END IF;
END
$$;
