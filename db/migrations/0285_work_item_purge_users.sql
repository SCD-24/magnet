-- Owning component: operational-store (done work-item purge; additive, idempotent).
-- ADR 0003 WP6: agent-runtime purges done work items older than 30 days on an hourly timer. The
-- per-tenant delete is runtime.purge_done_work_items(interval) (0260), which works on the one
-- tenant in app.user_id. This adds the missing half, the list of tenants that have something to
-- purge, in the pattern of policy.sweep_users (0151):
-- 1. runtime.work_item_purge_users(older_than, limit, after): user ids only, in id order, of users
--    with a done item whose done_at is older than the interval, for ids above `after` (the caller
--    pages with it), at most `limit` (capped at 500). SECURITY DEFINER, owned by runtime_owner,
--    EXECUTE for runtime_service (and the owner) only. A NULL or negative interval, a NULL limit
--    or a NULL `after` is treated as in purge_done_work_items: no user is listed for a NULL or
--    negative interval; a NULL `after` starts at the first id.
-- 2. runtime.work_item is FORCE RLS keyed on app.user_id, so a cross-tenant read sees nothing.
--    The policy done_sweep_read admits one SELECT without a tenant, only of done items whose
--    done_at is more than 30 days old (the retention floor: nothing younger is ever visible), and
--    only while current_user is runtime_owner (inside the definer function above) AND the
--    setting runtime.work_item_sweep is 'on'. Only that function sets it: with set_config(..., true)
--    (transaction-local) as its first step after the argument guard, restored to the caller's
--    value as its last. It is not a function-level SET clause: for a custom setting that needs
--    superuser or GRANT SET ON PARAMETER, and the migrator is a plain role (the first version
--    failed with 'permission denied to set parameter'). The function builds its whole result
--    (RETURN QUERY) before the restore, and a failure rolls the setting back with the statement or
--    savepoint, so it does not leak into the rest of the caller's transaction. The setting is a
--    guard against another runtime_owner definer function reading across tenants by accident; it
--    is not the security boundary (any role can set a custom setting).
--    The boundary is current_user = 'runtime_owner', which no service role can become, and the
--    fact that every runtime_owner definer function on this table filters by user_id itself. The
--    policy is permissive and FOR SELECT only: no write is reachable through it.
-- 3. A partial index on done_at, so the lister and the delete do not scan every item.
-- The caller then runs runtime.purge_done_work_items('30 days') once per listed user inside that
-- user's own transaction (app.user_id set), so a delete never leaves its tenant.
-- Forward-only, except once: this file was edited in place (ADR 0003 WP6) before any deploy had
-- applied it, to replace the function-level SET with set_config in the body (see 2).
SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS work_item_done_at_idx ON runtime.work_item (done_at, user_id)
  WHERE state = 'done';

DROP POLICY IF EXISTS done_sweep_read ON runtime.work_item;
CREATE POLICY done_sweep_read ON runtime.work_item FOR SELECT TO runtime_owner
  USING (current_user = 'runtime_owner'
    AND state = 'done' AND done_at < now() - interval '30 days'
    AND coalesce(current_setting('runtime.work_item_sweep', true), '') = 'on');

DROP FUNCTION IF EXISTS runtime.work_item_purge_users(interval, integer, public.ulid);
CREATE FUNCTION runtime.work_item_purge_users(
  p_older_than interval, p_limit integer, p_after public.ulid)
RETURNS TABLE (user_id public.ulid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
DECLARE
  v_prev text := coalesce(current_setting('runtime.work_item_sweep', true), '');
BEGIN
  IF p_older_than IS NULL OR p_older_than < interval '0' THEN RETURN; END IF;
  PERFORM set_config('runtime.work_item_sweep', 'on', true);
  RETURN QUERY
    SELECT u.uid FROM (
      SELECT DISTINCT i.user_id AS uid FROM runtime.work_item i
      WHERE i.state = 'done' AND i.done_at < now() - p_older_than
        AND (p_after IS NULL OR i.user_id > p_after)
    ) u
    ORDER BY u.uid
    LIMIT least(greatest(coalesce(p_limit, 1), 1), 500);
  PERFORM set_config('runtime.work_item_sweep', v_prev, true);
  RETURN;
END
$$;
ALTER FUNCTION runtime.work_item_purge_users(interval, integer, public.ulid)
  OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.work_item_purge_users(interval, integer, public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.work_item_purge_users(interval, integer, public.ulid)
  TO runtime_service;
