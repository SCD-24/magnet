-- Owning component: agent-runtime (ADR 0003 WP6 PR5 follow-up; forward-only, CREATE OR REPLACE).
-- Security review, F2/Info 2 on #1227: runtime facts (0286) and the facts agents write
-- (runtime.work_item_fact, 0261) shared one cap of 200 facts per item. A party could fill the
-- item with its own facts and silence the runtime's "not woken" notices, and a run of dropped
-- wakes could use up the room agents have for their own facts. This gives each its own cap:
-- 1. work_item_fact (0261) counts only facts whose source is not 'runtime' against its 200
--    ('work_item_limit' as before). Its body is otherwise the 0261 body, unchanged.
-- 2. work_item_runtime_fact (0286) counts only source 'runtime' facts against a cap of 50 per
--    item and returns false at the cap, as it did at 200 (it never raises for a full item). The
--    prompt shows only the newest 20 facts, so 50 is far more than a reader sees; a drop past the
--    cap still leaves its agent.message.dropped event and chat note.
-- An item can now hold up to 250 facts. Signatures, owners and grants are unchanged (restated
-- below as no-ops, so the file stands on its own).
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION runtime.work_item_fact(
  p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  a runtime.work_caller := runtime.work_actor(p_task_id, p_tainted);
  v_ref jsonb := nullif(p_args->'ref', 'null'::jsonb);
  v_source text := coalesce(p_args->>'source', 'self');
  v_from text := p_args->>'relayed_from';
  v_item runtime.work_item;
  v_id public.ulid;
BEGIN
  IF NOT coalesce((runtime.work_args_ok(p_args,
        ARRAY['item', 'claim', 'ref', 'source', 'relayed_from'])
      AND runtime.work_ulid_ok(p_args->'item') AND runtime.work_text_ok(p_args->'claim', 300)
      AND (v_ref IS NULL OR runtime.work_ref_arg_ok(v_ref))
      AND (NOT (p_args ? 'source') OR (jsonb_typeof(p_args->'source') = 'string'
        AND v_source IN ('self', 'relayed')))
      AND ((v_source = 'relayed') = (p_args ? 'relayed_from'))
      AND (NOT (p_args ? 'relayed_from') OR (runtime.work_ulid_ok(p_args->'relayed_from')
        AND v_from <> a.agent_id))), false) THEN
    RAISE EXCEPTION 'work_item_invalid';
  END IF;
  IF v_source = 'relayed' AND NOT runtime.work_agent_live(v_from::public.ulid) THEN
    RAISE EXCEPTION 'work_item_agent_unknown';
  END IF;
  v_item := runtime.work_load((p_args->>'item')::public.ulid, a, true);
  SELECT f.id INTO v_id FROM runtime.work_item_fact f
  WHERE f.item_id = v_item.id AND f.user_id = a.user_id AND f.observer_agent_id = a.agent_id
    AND f.claim = p_args->>'claim' AND coalesce(f.ref_value, '') = coalesce(v_ref->>'value', '')
    AND coalesce(f.ref_kind, '') = coalesce(v_ref->>'kind', '') AND f.source = v_source
    AND coalesce(f.relayed_from_agent_id::text, '') = coalesce(v_from, '');
  IF v_id IS NOT NULL THEN
    -- A repeat is no new fact, but a tainted repeat still taints the fact and the item.
    IF a.tainted THEN
      UPDATE runtime.work_item_fact SET tainted = true WHERE id = v_id AND user_id = a.user_id;
      UPDATE runtime.work_item SET tainted = true, updated_at = now()
        WHERE id = v_item.id AND user_id = a.user_id AND NOT tainted;
      v_item := runtime.work_load(v_item.id, a, true);
    END IF;
    RETURN jsonb_build_object('fact', jsonb_build_object('id', v_id, 'created', false),
      'item', jsonb_build_object('id', v_item.id, 'rev', v_item.rev, 'tainted', v_item.tainted));
  END IF;
  -- Runtime facts have a cap of their own (0292), so they cannot use up the agents' 200.
  IF (SELECT count(*) FROM runtime.work_item_fact f
      WHERE f.item_id = v_item.id AND f.user_id = a.user_id AND f.source <> 'runtime') >= 200 THEN
    RAISE EXCEPTION 'work_item_limit';
  END IF;
  v_id := runtime.plan_new_id();
  INSERT INTO runtime.work_item_fact (id, item_id, user_id, claim, observer_agent_id, source,
    relayed_from_agent_id, ref_kind, ref_value, task_id, tainted)
  VALUES (v_id, v_item.id, a.user_id, p_args->>'claim', a.agent_id, v_source, v_from::public.ulid,
    v_ref->>'kind', v_ref->>'value', a.task_id, a.tainted);
  UPDATE runtime.work_item SET tainted = tainted OR a.tainted, updated_at = now()
    WHERE id = v_item.id AND user_id = a.user_id RETURNING * INTO v_item;
  RETURN jsonb_build_object('fact', jsonb_build_object('id', v_id, 'created', true),
    'item', jsonb_build_object('id', v_item.id, 'rev', v_item.rev, 'tainted', v_item.tainted));
END $$;

CREATE OR REPLACE FUNCTION runtime.work_item_runtime_fact(
  p_item_id public.ulid, p_agent_id public.ulid, p_claim_code text, p_rev integer)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_claim text;
  v_rows integer;
BEGIN
  IF coalesce(v_user, '') = '' THEN RETURN false; END IF;
  IF p_item_id IS NULL OR p_agent_id IS NULL OR p_rev IS NULL OR p_rev < 1 THEN
    RAISE EXCEPTION 'work_item_invalid';
  END IF;
  v_claim := CASE p_claim_code
    WHEN 'wake_coalesced' THEN
      'runtime: not woken for rev ' || p_rev || ': it already has an open wake for this item'
    WHEN 'taint_held' THEN
      'runtime: not woken for rev ' || p_rev || ': the wake is held for the owner''s approval'
    WHEN 'guard_denied' THEN
      'runtime: not woken for rev ' || p_rev || ': the Guard denied the wake'
    WHEN 'guard_unavailable' THEN
      'runtime: not woken for rev ' || p_rev || ': the Guard was unavailable'
    WHEN 'no_active_version' THEN
      'runtime: not woken for rev ' || p_rev || ': it has no active definition'
    WHEN 'wake_limit' THEN
      'runtime: not woken for rev ' || p_rev || ': the wake limit for this item or agent is reached'
    WHEN 'recipient_opted_out' THEN
      'runtime: not woken for rev ' || p_rev || ': it does not have the work_item tool'
    ELSE NULL
  END;
  IF v_claim IS NULL THEN RAISE EXCEPTION 'work_item_invalid'; END IF;
  -- The observer must be a party to the item (owner, assigner, the agent it waits on, or an access
  -- row: the same test as work_item_snapshot), so a fact can name no agent that has no part in it.
  IF NOT EXISTS (
    SELECT 1 FROM runtime.work_item i
    WHERE i.id = p_item_id AND i.user_id = v_user
      AND (p_agent_id IN (i.owner_agent_id, i.assigner_agent_id, i.waiting_on_agent_id)
        OR EXISTS (SELECT 1 FROM runtime.work_item_access x
                   WHERE x.item_id = i.id AND x.user_id = i.user_id AND x.agent_id = p_agent_id)))
  THEN RETURN false; END IF;
  IF (SELECT count(*) FROM runtime.work_item_fact f
      WHERE f.item_id = p_item_id AND f.user_id = v_user AND f.source = 'runtime') >= 50 THEN
    RETURN false;
  END IF;
  INSERT INTO runtime.work_item_fact (id, item_id, user_id, claim, observer_agent_id, source)
  VALUES (runtime.plan_new_id(), p_item_id, v_user, v_claim, p_agent_id, 'runtime')
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows > 0;
END
$$;

ALTER FUNCTION runtime.work_item_fact(public.ulid, jsonb, boolean) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.work_item_fact(public.ulid, jsonb, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.work_item_fact(public.ulid, jsonb, boolean)
  TO agent_worker_work_item;
ALTER FUNCTION runtime.work_item_runtime_fact(public.ulid, public.ulid, text, integer)
  OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.work_item_runtime_fact(public.ulid, public.ulid, text, integer)
  FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.work_item_runtime_fact(public.ulid, public.ulid, text, integer)
  TO runtime_service;
