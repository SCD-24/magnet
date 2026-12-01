-- Owning component: operational-store (the routine a task descends from; additive, idempotent).
-- Refs #860 (M1 of the Guard grant stage, infosec review of #1357). The grant stage reads a
-- routine's grant for the task whose runtime.task.routine_id is set. A routine run's delegated
-- children, sub-agents and agent-message wakes are unattended too but carried no routine_id, so
-- they skipped the grant. routine_id itself must stay on the routine's own run (the overlap gate,
-- the run caps and the run list count it), so the origin travels in its own column:
-- runtime.task.origin_routine_id is the routine a task descends from, copied by agent-runtime from
-- the parent task (its routine_id, else its own origin) when it inserts a delegated child, a
-- sub-agent's child or a wake task. NULL means no routine in the lineage. Nothing sets it from a
-- request or a model: it is written by the same inserts that write parent_task_id.
-- Locks: ALTER TABLE takes an ACCESS EXCLUSIVE lock on runtime.task until this migration commits;
-- adding a nullable column is a catalog change only, and lock_timeout bounds the wait (on a
-- timeout the transaction rolls back and the next migrate run retries the file).
SET LOCAL lock_timeout = '5s';

ALTER TABLE runtime.task ADD COLUMN IF NOT EXISTS origin_routine_id public.ulid;

-- The Guard's one answer: the routine a task runs for or descends from, and whether that could be
-- decided. Sources, in order: the task's own routine_id or origin_routine_id, the nearest ancestor
-- (parent_task_id) that has either, and the routine of the root task of the task's run (run_id is
-- the routine run's own task id, and every descendant keeps it), so a child made before this column
-- existed still resolves. resolved is true when a routine was found or the chain ended at a task
-- with no parent; it is false when the task is not visible, a parent row is missing, or the chain
-- is deeper than 32, so the Guard can refuse in enforce instead of reading "no routine". Same
-- shape as policy.run_request (0230): SECURITY DEFINER owned by runtime_owner, EXECUTE only for
-- policy_owner. runtime_owner's task_principal_lookup policy (0010) sees every tenant's tasks, so
-- the function filters on app.user_id itself, for every task it reads.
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
