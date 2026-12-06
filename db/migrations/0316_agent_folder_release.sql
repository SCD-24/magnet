-- Owning component: computer-runtime (schema computer, event_log policy; re-created, idempotent).
-- Refs #1430 E1 (D1: deleting an agent releases its own shared folder through the 7-day path).
--
-- 1. computer_service may also append the system event shared_file.agent_folder_released (agent id
--    and counts, never a path or key), once per batch of an agent folder release. The policy is
--    0298's, with that type added to the system list.
-- 2. The orphan reconcile must find agents purged from registry.agent (an agent.deleted event
--    exists) that still have shared files under agents/<agent>/ (a write that landed after the
--    delete, or a folder of an agent purged before this release) before any app.user_id is known.
--    As list_agents_with_rows (0150): computer_owner may SELECT computer.shared_file only while
--    current_user is computer_owner, inside the SECURITY DEFINER function below. It returns user
--    and agent ids only, never a path. Whether each agent still exists is read later under its
--    user's tenant.
--
-- Locks: the two CREATE INDEX statements (not CONCURRENTLY: the migrator runs every file inside a
-- transaction) come first. Each takes a SHARE lock on its table and holds it until this migration
-- commits, so appends to event_log.event (and writes to computer.shared_file) wait for the
-- builds; reads continue. The policy statements come after them because DROP POLICY / CREATE
-- POLICY take an ACCESS EXCLUSIVE lock on event_log.event until commit: in this order that lock
-- is held only for the short statements after the builds, not during them. lock_timeout bounds
-- only the wait to get a lock, not the builds. On a timeout the transaction rolls back, nothing
-- is recorded in schema_migrations, and the next migrate run retries the file (IF NOT EXISTS: an
-- index that already exists is not rebuilt, though its SHARE lock is still taken).
-- event_log.event is append-only: no row is changed.
SET LOCAL lock_timeout = '5s';

-- Index for the agent.deleted lookup of list_agents_with_folders below. It holds only the rare
-- agent.deleted rows, so the build reads the table once and writes a tiny index.
CREATE INDEX IF NOT EXISTS event_agent_deleted_idx
  ON event_log.event (user_id, (payload ->> 'agent_id'))
  WHERE type = 'agent.deleted';

-- The bound of the hourly cross-tenant scan: only the rows under agents/.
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

-- Evidence that an agent was permanently deleted: the system agent.deleted event that
-- registry.purge_agent appends (payload agent_id). Without it, a folder agents/<ulid>/ is not an
-- agent's folder (a user or a VM sync can create one for any ulid) and is never released here.
-- computer_owner may read only those events, and only inside the SECURITY DEFINER function below.
DROP POLICY IF EXISTS computer_owner_agent_deleted ON event_log.event;
CREATE POLICY computer_owner_agent_deleted ON event_log.event
  FOR SELECT TO computer_owner
  USING (current_user = 'computer_owner' AND type = 'agent.deleted' AND trust = 'system');

-- One page of (user, agent) pairs with a file under agents/<agent>/ or a bare agents/<agent> row
-- whose agent was permanently deleted (an agent.deleted event), strictly after
-- (p_after_user, p_after_agent); pass '' and '' for the first page.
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
