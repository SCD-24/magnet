-- Owning component: agent-runtime (ADR 0003 follow-up of #1263 L1, issue #1267 item 1; forward-only,
-- CREATE OR REPLACE). runtime.work_item_snapshot (0262) showed the newest 20 facts of any source, so
-- a party that wrote 20 facts of its own pushed a runtime notice (for example "not woken") out of
-- the woken agent's prompt. The cap of 0292 does not help here: it limits how many facts there are,
-- not which ones the prompt shows.
-- Now the snapshot's `facts` are: every runtime fact first (at most 50 per item, 0292), then the
-- newest 20 facts the agents wrote (source self or relayed), each group oldest first. An agent's
-- facts can no longer push a runtime fact out. `fact_count` still counts all facts, so the frame's
-- "newest N of M" line stays true. Signature, owner, grants and everything else are as in 0262
-- (restated below as no-ops, so the file stands on its own). work_item_json is not changed: the
-- work_item_show tool keeps its own window of 200.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION runtime.work_item_snapshot(p_item public.ulid, p_recipient public.ulid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v runtime.work_item;
  v_role text;
  v_json jsonb;
BEGIN
  IF coalesce(v_user, '') = '' THEN RETURN NULL; END IF;
  SELECT i.* INTO v FROM runtime.work_item i WHERE i.id = p_item AND i.user_id = v_user;
  IF NOT FOUND THEN RETURN NULL; END IF;
  v_role := CASE
    WHEN v.owner_agent_id = p_recipient THEN 'owner'
    WHEN v.assigner_agent_id = p_recipient THEN 'assigner'
    WHEN v.waiting_on_agent_id = p_recipient THEN 'waiting_on'
    WHEN EXISTS (SELECT 1 FROM runtime.work_item_access x WHERE x.item_id = v.id
      AND x.user_id = v.user_id AND x.agent_id = p_recipient) THEN 'handed'
    END;
  IF v_role IS NULL THEN RETURN NULL; END IF;
  -- 250 is the most an item can hold (200 agent facts + 50 runtime facts, 0292), so this reads all.
  v_json := runtime.work_item_json(v, 250);
  RETURN jsonb_set(v_json, '{facts}', coalesce((
      SELECT jsonb_agg(s.j ORDER BY s.is_agent, s.n)
      FROM (
        SELECT e.j, e.n, (e.j->>'source' <> 'runtime') AS is_agent,
          row_number() OVER (PARTITION BY (e.j->>'source' <> 'runtime') ORDER BY e.n DESC) AS rk
        FROM jsonb_array_elements(v_json->'facts') WITH ORDINALITY AS e(j, n)
      ) s
      WHERE NOT s.is_agent OR s.rk <= 20), '[]'::jsonb))
    || jsonb_build_object('role', v_role,
    'tainted', v.tainted OR EXISTS (SELECT 1 FROM runtime.work_item_fact f
      WHERE f.item_id = v.id AND f.user_id = v.user_id AND f.tainted));
END $$;

ALTER FUNCTION runtime.work_item_snapshot(public.ulid, public.ulid) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.work_item_snapshot(public.ulid, public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.work_item_snapshot(public.ulid, public.ulid) TO runtime_service;
