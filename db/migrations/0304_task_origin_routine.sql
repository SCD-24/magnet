SET LOCAL lock_timeout = '5s';

ALTER TABLE runtime.task ADD COLUMN IF NOT EXISTS origin_routine_id public.ulid;

DROP FUNCTION IF EXISTS policy.task_routine_origin(public.ulid);

CREATE FUNCTION policy.task_routine_origin(p_task_id public.ulid)
RETURNS TABLE (origin text, resolved boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime
AS $$
  WITH RECURSIVE chain AS (
    SELECT t.id, t.routine_id AS rid, t.origin_routine_id AS oid, t.parent_task_id AS up,
           t.run_id, 0 AS depth
    FROM runtime.task t
    WHERE t.id = p_task_id AND t.user_id = current_setting('app.user_id', true)
    UNION ALL
    SELECT p.id, p.routine_id, p.origin_routine_id, p.parent_task_id, p.run_id, c.depth + 1
    FROM chain c
    JOIN runtime.task p ON p.id = c.up AND p.user_id = current_setting('app.user_id', true)
    WHERE c.rid IS NULL AND c.oid IS NULL AND c.depth < 32
  ),
  by_chain AS (
    SELECT coalesce(c.rid, c.oid)::text AS routine FROM chain c
    WHERE c.rid IS NOT NULL OR c.oid IS NOT NULL
    ORDER BY c.depth LIMIT 1
  ),
  by_run AS (
    SELECT r.routine_id::text AS routine
    FROM chain c
    JOIN runtime.task r ON r.id = c.run_id AND r.user_id = current_setting('app.user_id', true)
    WHERE c.depth = 0 AND r.routine_id IS NOT NULL
  )
  SELECT
    coalesce((SELECT routine FROM by_chain), (SELECT routine FROM by_run)),
    EXISTS (SELECT 1 FROM by_chain) OR EXISTS (SELECT 1 FROM by_run)
      OR coalesce((SELECT c.up IS NULL FROM chain c ORDER BY c.depth DESC LIMIT 1), false)
$$;
GRANT CREATE ON SCHEMA policy TO runtime_owner;
ALTER FUNCTION policy.task_routine_origin(public.ulid) OWNER TO runtime_owner;
REVOKE CREATE ON SCHEMA policy FROM runtime_owner;
REVOKE EXECUTE ON FUNCTION policy.task_routine_origin(public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.task_routine_origin(public.ulid) TO policy_owner;
