-- Owning component: operational-store (done work-item purge; forward-only, idempotent).
-- infosec-mag, review of 0285 (#1226), finding L2/Low: runtime.purge_done_work_items(interval)
-- (0260) deletes every done item of one tenant past the retention in ONE statement. For a tenant
-- with a large backlog (the first pass after the purge is switched on, or after a long outage)
-- that statement, with its cascade to the facts and access rows, can run past the 30 s statement
-- timeout, fail, roll back, and fail again at every hourly pass.
-- This replaces the body with a bounded one: one call deletes at most 500 done items, oldest
-- first, and returns how many it deleted. The caller (agent-runtime, src/work-item-purge.ts)
-- calls it again, each call in a transaction of its own, until it returns 0 or its per-pass
-- limit is reached; what is left is picked up by the next pass (the lister names the user again).
-- Nothing else changes: the signature, the owner, the grants, the tenant filter (app.user_id),
-- the "NULL or negative interval removes nothing" rule and the return type are as in 0260, so
-- schema-ownership.yaml keeps its entry and a caller that calls once still works (it purges up
-- to one batch). The batch is chosen with FOR UPDATE SKIP LOCKED, so a row another transaction
-- holds is left for the next call instead of making this one wait.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION runtime.purge_done_work_items(p_older_than interval)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_items integer;
BEGIN
  IF coalesce(v_user, '') = '' OR p_older_than IS NULL OR p_older_than < interval '0' THEN
    RETURN 0;
  END IF;
  DELETE FROM runtime.work_item
    WHERE id IN (
      SELECT i.id FROM runtime.work_item i
      WHERE i.user_id = v_user AND i.state = 'done' AND i.done_at < now() - p_older_than
      ORDER BY i.done_at, i.id
      LIMIT 500
      FOR UPDATE SKIP LOCKED)
      AND user_id = v_user;
  GET DIAGNOSTICS v_items = ROW_COUNT;
  RETURN v_items;
END
$$;
-- Re-stated so the file stands on its own; CREATE OR REPLACE keeps both, and these are no-ops.
ALTER FUNCTION runtime.purge_done_work_items(interval) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.purge_done_work_items(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.purge_done_work_items(interval) TO runtime_service;
