-- Owning component: operational-store (computer settings move to computer-runtime; idempotent).
-- Computer Runtime now owns computer.agent_settings: it reads them to place an agent's desktop
-- (shared VM by default, isolated VM on opt-in) and saves them on behalf of Platform API, which only
-- proxies GET/PUT .../computer/settings to it. So the write grants move from Platform API's
-- platform_api_computer role to computer_service. Row-level security is unchanged: every
-- statement runs with app.user_id set, and the WITH CHECK still requires an owned agent.

-- computer_service saves settings (it already has SELECT, USAGE on the schemas and
-- SELECT (id, owner_id) ON registry.agent for the WITH CHECK).
GRANT USAGE ON SCHEMA computer TO computer_service;
GRANT USAGE ON SCHEMA registry TO computer_service;
GRANT SELECT (id, owner_id) ON registry.agent TO computer_service;
GRANT SELECT, INSERT, UPDATE ON computer.agent_settings TO computer_service;

-- computer_service appends computer.settings_changed (system, from computer-runtime) next to its
-- other event shapes. Restrictive policies are ANDed, so this replaces 0034's single policy with
-- one that keeps its shapes and adds the fourth.
GRANT USAGE ON SCHEMA event_log TO computer_service;
GRANT INSERT ON event_log.event TO computer_service;
DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;
CREATE POLICY computer_service_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO computer_service
  WITH CHECK (
    (type IN ('computer.state_changed', 'computer.control_changed', 'computer.settings_changed')
      AND trust = 'system' AND source = 'computer-runtime')
    OR (type LIKE 'shared_file.%' AND trust = 'untrusted' AND source LIKE 'agent:%')
  );

-- Platform API can no longer write the computer schema's settings or audit them.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_computer') THEN
    REVOKE INSERT, UPDATE ON computer.agent_settings FROM platform_api_computer;
    REVOKE INSERT ON event_log.event FROM platform_api_computer;
    DROP POLICY IF EXISTS platform_api_computer_insert_types ON event_log.event;
  END IF;
END
$$;
