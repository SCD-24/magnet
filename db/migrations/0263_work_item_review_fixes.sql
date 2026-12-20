SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION runtime.purge_agent_work_items(p_agent_id public.ulid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_items integer;
BEGIN
  IF coalesce(v_user, '') = '' THEN RETURN 0; END IF;
  DELETE FROM runtime.work_item WHERE owner_agent_id = p_agent_id AND user_id = v_user;
  GET DIAGNOSTICS v_items = ROW_COUNT;
  DELETE FROM runtime.work_item_access WHERE agent_id = p_agent_id AND user_id = v_user;
  UPDATE runtime.work_item SET assigner_agent_id = NULL, rev = rev + 1, updated_at = now()
    WHERE assigner_agent_id = p_agent_id AND user_id = v_user;
  UPDATE runtime.work_item SET waiting_on_agent_id = NULL, rev = rev + 1, updated_at = now(),
    state = CASE WHEN state = 'waiting' THEN 'open' ELSE state END
    WHERE waiting_on_agent_id = p_agent_id AND user_id = v_user;
  RETURN v_items;
END
$$;

DROP INDEX IF EXISTS runtime.work_item_fact_dedupe_key;
CREATE UNIQUE INDEX IF NOT EXISTS work_item_fact_dedupe_key
  ON runtime.work_item_fact (item_id, observer_agent_id, md5(claim), coalesce(ref_kind, ''),
    coalesce(ref_value, ''), source, coalesce(relayed_from_agent_id::text, ''));
