GRANT USAGE ON SCHEMA computer TO computer_service;
GRANT USAGE ON SCHEMA registry TO computer_service;
GRANT SELECT (id, owner_id) ON registry.agent TO computer_service;
GRANT SELECT, INSERT, UPDATE ON computer.agent_settings TO computer_service;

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

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_computer') THEN
    REVOKE INSERT, UPDATE ON computer.agent_settings FROM platform_api_computer;
    REVOKE INSERT ON event_log.event FROM platform_api_computer;
    DROP POLICY IF EXISTS platform_api_computer_insert_types ON event_log.event;
  END IF;
END
$$;
