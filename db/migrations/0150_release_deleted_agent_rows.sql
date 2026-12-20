GRANT DELETE ON computer.control_lock TO computer_service;

DROP POLICY IF EXISTS orphan_scan ON computer.desktop;
CREATE POLICY orphan_scan ON computer.desktop
  FOR SELECT TO computer_owner USING (current_user = 'computer_owner');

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
