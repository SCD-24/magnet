-- Owning component: operational-store (done work-item purge; forward-only, idempotent).
-- 0291 bounded runtime.purge_done_work_items(interval) to 500 done items per call with
-- DELETE ... WHERE id IN (SELECT ... ORDER BY done_at, id LIMIT 500 FOR UPDATE SKIP LOCKED).
-- That bound held only for some plans. When the planner put the subquery on the inner side of a
-- nested-loop semi join, it ran the subquery again for every candidate row, and each run skipped
-- the rows this DELETE had already removed, so the 500-row window slid forward and one call could
-- delete the tenant's whole backlog (1200 of 1200 in the 0291 test with the rows stored oldest
-- first; 514 in a CI run). The statement then has the size 0291 was written to prevent.
-- This body picks and locks the batch in one statement that runs once, keeps its ids in an array,
-- and deletes exactly those ids, so a call deletes at most 500 items whatever the plan. Nothing
-- else changes: the signature, the owner, the grants, the tenant filter (app.user_id), the
-- "NULL or negative interval removes nothing" rule, the oldest-first order, SKIP LOCKED and the
-- return type (how many items were deleted) are as in 0291.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION runtime.purge_done_work_items(p_older_than interval)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_ids text[];
  v_items integer;
BEGIN
  IF coalesce(v_user, '') = '' OR p_older_than IS NULL OR p_older_than < interval '0' THEN
    RETURN 0;
  END IF;
  SELECT array_agg(b.id) INTO v_ids
    FROM (SELECT i.id FROM runtime.work_item i
          WHERE i.user_id = v_user AND i.state = 'done' AND i.done_at < now() - p_older_than
          ORDER BY i.done_at, i.id
          LIMIT 500
          FOR UPDATE SKIP LOCKED) b;
  IF v_ids IS NULL THEN
    RETURN 0;
  END IF;
  DELETE FROM runtime.work_item WHERE id = ANY (v_ids) AND user_id = v_user;
  GET DIAGNOSTICS v_items = ROW_COUNT;
  RETURN v_items;
END
$$;
-- Re-stated so the file stands on its own; CREATE OR REPLACE keeps both, and these are no-ops.
ALTER FUNCTION runtime.purge_done_work_items(interval) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.purge_done_work_items(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.purge_done_work_items(interval) TO runtime_service;
