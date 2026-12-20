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
ALTER FUNCTION runtime.purge_done_work_items(interval) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.purge_done_work_items(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.purge_done_work_items(interval) TO runtime_service;
