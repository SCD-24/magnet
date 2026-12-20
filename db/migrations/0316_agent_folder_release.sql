SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS event_agent_deleted_idx
  ON event_log.event (user_id, (payload ->> 'agent_id'))
  WHERE type = 'agent.deleted';

CREATE INDEX IF NOT EXISTS shared_file_agent_folder_idx
  ON computer.shared_file (user_id, path COLLATE "C")
  WHERE starts_with(path COLLATE "C", 'agents/');

DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;
CREATE POLICY computer_service_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO computer_service
  WITH CHECK (
    (type IN ('computer.state_changed', 'computer.control_changed', 'computer.settings_changed',
              'computer.action_executed', 'computer.action_refused', 'computer.deleted',
              'computer.package_offer_opened', 'computer.packages_reinstalled',
              'computer.packages_reinstall_failed', 'tool.outcome',
              'computer.keep_awake_check_due', 'computer.wake_fired',
              'computer.programs_restored', 'computer.keep_awake_auto_renewed',
              'shared_file.agent_folder_released')
      AND trust = 'system' AND source = 'computer-runtime')
    OR (type LIKE 'shared_file.%' AND trust = 'untrusted' AND source LIKE 'agent:%')
  );

DROP POLICY IF EXISTS orphan_scan ON computer.shared_file;
CREATE POLICY orphan_scan ON computer.shared_file
  FOR SELECT TO computer_owner USING (current_user = 'computer_owner');

DROP POLICY IF EXISTS computer_owner_agent_deleted ON event_log.event;
CREATE POLICY computer_owner_agent_deleted ON event_log.event
  FOR SELECT TO computer_owner
  USING (current_user = 'computer_owner' AND type = 'agent.deleted' AND trust = 'system');

CREATE OR REPLACE FUNCTION computer.list_agents_with_folders(
  p_after_user text, p_after_agent text, p_limit int
) RETURNS TABLE (user_id text, agent_id text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, computer
AS $$
  SELECT r.user_id, r.agent_id FROM (
    SELECT DISTINCT f.user_id::text AS user_id,
      substring(f.path FROM '^agents/([0-7][0-9A-HJKMNP-TV-Z]{25})(?:/|$)') AS agent_id
    FROM computer.shared_file f
    WHERE starts_with(f.path COLLATE "C", 'agents/')
  ) r
  WHERE r.agent_id IS NOT NULL
    AND (r.user_id, r.agent_id) > (p_after_user, p_after_agent)
    AND EXISTS (
      SELECT 1 FROM event_log.event e
      WHERE e.user_id = r.user_id AND e.type = 'agent.deleted' AND e.trust = 'system'
        AND e.payload ->> 'agent_id' = r.agent_id)
  ORDER BY r.user_id, r.agent_id
  LIMIT greatest(least(p_limit, 1000), 1)
$$;
ALTER FUNCTION computer.list_agents_with_folders(text, text, int) OWNER TO computer_owner;
REVOKE EXECUTE ON FUNCTION computer.list_agents_with_folders(text, text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.list_agents_with_folders(text, text, int) TO computer_service;
