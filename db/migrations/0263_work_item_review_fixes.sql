-- Owning component: operational-store (work-item store fixes found in the review of ADR 0003 WP2;
-- additive, idempotent). Forward-only: a defect is fixed by a later migration.
-- 1. runtime.purge_agent_work_items (0260) changed items without bumping rev or updated_at, so a
--    caller that compares rev (expect_rev, task.work_item_rev) or orders by updated_at did not see
--    the change. Both UPDATEs now set rev = rev + 1 and updated_at = now(). An item that was
--    `waiting` on the purged agent has nobody left to wait for and moves to `open` (the owner
--    takes it up again; `blocked` stays blocked, the owner decides). An item whose assigner was
--    purged just loses the assigner: the owner may then take it to done.
-- 2. The fact dedupe key (0260 work_item_fact_dedupe_key) ignored source, ref_kind and
--    relayed_from_agent_id, so a relayed claim could be swallowed by an earlier self claim of the
--    same text. The key now holds them, so work_item_fact (0261) finds the same set.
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
