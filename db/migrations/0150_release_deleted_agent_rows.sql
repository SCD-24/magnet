-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- A deleted agent's desktop row on its user's shared VM and its control lock row are released:
-- when the agent is deleted, and by a reconcile that finds the rows of agents no longer in
-- registry.agent (services/computer-runtime/src/release.rs).

-- The release deletes the lock row under the user's tenant_isolation (0034).
GRANT DELETE ON computer.control_lock TO computer_service;

-- The reconcile must find desktop and lock rows across tenants before any app.user_id is known.
-- As idle_scan (0028) and due_scan (0034): computer_owner may SELECT, but only while current_user
-- is computer_owner, inside the SECURITY DEFINER function below. Whether each agent still exists
-- is then read under its user's tenant, never here: without app.user_id every agent would read
-- as missing.
DROP POLICY IF EXISTS orphan_scan ON computer.desktop;
CREATE POLICY orphan_scan ON computer.desktop
  FOR SELECT TO computer_owner USING (current_user = 'computer_owner');

-- One page of (user, agent) pairs with a desktop or control lock row, strictly after
-- (p_after_user, p_after_agent); pass '' and '' for the first page.
CREATE OR REPLACE FUNCTION computer.list_agents_with_rows(
  p_after_user text, p_after_agent text, p_limit int
) RETURNS TABLE (user_id public.ulid, agent_id public.ulid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, computer
AS $$
  SELECT r.user_id, r.agent_id FROM (
    SELECT d.user_id, d.agent_id FROM computer.desktop d
    UNION
    SELECT l.user_id, l.agent_id FROM computer.control_lock l
  ) r
  WHERE (r.user_id::text, r.agent_id::text) > (p_after_user, p_after_agent)
  ORDER BY r.user_id::text, r.agent_id::text
  LIMIT p_limit
$$;
ALTER FUNCTION computer.list_agents_with_rows(text, text, int) OWNER TO computer_owner;
REVOKE EXECUTE ON FUNCTION computer.list_agents_with_rows(text, text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.list_agents_with_rows(text, text, int) TO computer_service;
