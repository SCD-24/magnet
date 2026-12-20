DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_model_routing') THEN
    CREATE ROLE platform_api_model_routing NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'platform_api_model_routing', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_api_model_routing TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS runtime.user_model_routing (
  user_id public.ulid PRIMARY KEY,
  tiers jsonb NOT NULL DEFAULT '{}'::jsonb,
  decider_source text CHECK (decider_source IN ('typesafe', 'openrouter', 'chat')),
  decider_provider text,
  decider_model text,
  allow_stronger boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE runtime.user_model_routing OWNER TO runtime_owner;
ALTER TABLE runtime.user_model_routing ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.user_model_routing FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.user_model_routing;
CREATE POLICY tenant_isolation ON runtime.user_model_routing
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT USAGE ON SCHEMA runtime TO platform_api_model_routing, runtime_service;
GRANT SELECT, INSERT, UPDATE ON runtime.user_model_routing TO platform_api_model_routing;
GRANT SELECT ON runtime.user_model_routing TO runtime_service;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    GRANT platform_api_model_routing TO magnet_platform_api;
  END IF;
END
$$;
