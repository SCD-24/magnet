-- Owning component: operational-store (per-user system guidance overrides; additive, idempotent).
-- The built-in guidance sections (keys and default texts) ship in @magnet/api-contract
-- (system-guidance); a row here replaces one section's text for one user. Resetting a section
-- deletes its row. Platform API writes the rows; the agent runtime reads them.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_guidance') THEN
    CREATE ROLE platform_api_guidance NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'platform_api_guidance', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_api_guidance TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS runtime.user_system_guidance (
  user_id public.ulid NOT NULL,
  key text NOT NULL CHECK (key IN (
    'computer_use', 'installing_software', 'files_and_sharing',
    'downloads_and_network', 'batching', 'routines'
  )),
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 4000),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);

ALTER TABLE runtime.user_system_guidance OWNER TO runtime_owner;
ALTER TABLE runtime.user_system_guidance ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.user_system_guidance FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.user_system_guidance;
CREATE POLICY tenant_isolation ON runtime.user_system_guidance
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT USAGE ON SCHEMA runtime TO platform_api_guidance, runtime_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON runtime.user_system_guidance TO platform_api_guidance;
GRANT SELECT ON runtime.user_system_guidance TO runtime_service;

-- Dev service role inherits the NOLOGIN role, only where it exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    GRANT platform_api_guidance TO magnet_platform_api;
  END IF;
END
$$;
