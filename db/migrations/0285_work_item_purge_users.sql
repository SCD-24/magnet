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
