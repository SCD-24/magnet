DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_computer') THEN
    CREATE ROLE platform_api_computer NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles, so the
  -- RESTRICTIVE insert policy below does not bind the migrator.
  IF pg_has_role(current_user, 'platform_api_computer', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_api_computer TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS computer.agent_settings (
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  isolated boolean NOT NULL DEFAULT false,
  shared_enabled boolean NOT NULL DEFAULT false,
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, agent_id)
);

ALTER TABLE computer.agent_settings OWNER TO computer_owner;
ALTER TABLE computer.agent_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.agent_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.agent_settings;
CREATE POLICY tenant_isolation ON computer.agent_settings
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (
    user_id = current_setting('app.user_id', true)
    AND agent_id IN (
      SELECT id FROM registry.agent WHERE owner_id = current_setting('app.user_id', true))
  );

GRANT USAGE ON SCHEMA computer TO platform_api_computer, platform_api_reader, computer_service;
GRANT USAGE ON SCHEMA registry TO platform_api_computer;
GRANT SELECT (id, owner_id) ON registry.agent TO platform_api_computer;
GRANT SELECT ON computer.agent_settings TO platform_api_reader, computer_service;
GRANT SELECT, INSERT, UPDATE ON computer.agent_settings TO platform_api_computer;

GRANT USAGE ON SCHEMA event_log TO platform_api_computer;
GRANT INSERT ON event_log.event TO platform_api_computer;
DROP POLICY IF EXISTS platform_api_computer_insert_types ON event_log.event;
CREATE POLICY platform_api_computer_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO platform_api_computer
  WITH CHECK (type = 'computer.settings_changed' AND trust = 'user' AND source = 'platform-api');

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    GRANT platform_api_computer TO magnet_platform_api;
  END IF;
END
$$;
