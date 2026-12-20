GRANT SELECT (id, type, payload, occurred_at, source, trust) ON event_log.event TO registry_owner;
DROP POLICY IF EXISTS registry_owner_select_decisions ON event_log.event;
CREATE POLICY registry_owner_select_decisions ON event_log.event FOR SELECT TO registry_owner
  USING (
    type IN ('account.approved', 'account.rejected')
    AND source = 'agent-registry' AND trust = 'system'
  );

CREATE OR REPLACE FUNCTION registry.list_account_decisions(
  p_limit int DEFAULT 50, p_before_id text DEFAULT NULL
)
RETURNS TABLE (
  event_id text, decided_at timestamptz, decision text,
  actor_user_id text, actor_username text, target_user_id text, target_username text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, registry
AS $$
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 200 THEN
    RAISE EXCEPTION 'list_account_decisions limit must be 1 to 200';
  END IF;
  RETURN QUERY
  SELECT e.id::text, e.occurred_at,
         CASE e.type WHEN 'account.approved' THEN 'approved' ELSE 'rejected' END,
         (e.payload ->> 'actor'), a.username, (e.payload ->> 'target'), t.username
    FROM event_log.event e
    LEFT JOIN registry."user" a ON a.id::text = e.payload ->> 'actor'
    LEFT JOIN registry."user" t ON t.id::text = e.payload ->> 'target'
   WHERE e.type IN ('account.approved', 'account.rejected')
     AND e.source = 'agent-registry'
     AND (p_before_id IS NULL OR e.id::text < p_before_id)
   ORDER BY e.id DESC
   LIMIT p_limit;
END
$$;

ALTER FUNCTION registry.list_account_decisions(int, text) OWNER TO registry_owner;
REVOKE EXECUTE ON FUNCTION registry.list_account_decisions(int, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry.list_account_decisions(int, text) TO registry_service;
