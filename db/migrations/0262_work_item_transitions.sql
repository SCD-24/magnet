SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION runtime.work_edge_ok(p_from text, p_to text) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(CASE p_from
    WHEN 'open' THEN p_to IN ('in_progress', 'waiting', 'blocked', 'done')
    WHEN 'in_progress' THEN p_to IN ('waiting', 'blocked', 'done', 'open')
    WHEN 'waiting' THEN p_to IN ('in_progress', 'blocked', 'done', 'open')
    WHEN 'blocked' THEN p_to IN ('in_progress', 'waiting', 'open', 'done')
    WHEN 'done' THEN p_to = 'open'
    ELSE false END, false)
$$;

CREATE OR REPLACE FUNCTION runtime.work_may_move(
  p_item runtime.work_item, p_agent public.ulid, p_to text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public AS $$
  SELECT coalesce(
    (p_item.owner_agent_id = p_agent AND NOT (p_to = 'done' AND p_item.assigner_agent_id IS NOT NULL))
    OR (p_item.assigner_agent_id = p_agent AND (p_to IN ('open', 'blocked')
      OR (p_to = 'done' AND p_item.state = 'waiting' AND p_item.waiting_on_agent_id = p_agent)))
    OR (p_item.state = 'waiting' AND p_item.waiting_on_agent_id = p_agent AND p_to = 'in_progress'),
    false)
$$;

CREATE OR REPLACE FUNCTION runtime.work_recipients(p_candidates text[], p_actor public.ulid)
RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT coalesce((SELECT array_agg(s.x ORDER BY s.n) FROM (
    SELECT u.x, min(u.n) AS n FROM unnest(p_candidates) WITH ORDINALITY AS u(x, n)
    WHERE u.x IS NOT NULL AND u.x <> p_actor::text GROUP BY u.x ORDER BY min(u.n) LIMIT 3) s),
    '{}'::text[])
$$;

CREATE OR REPLACE FUNCTION runtime.work_emit(
  p_item runtime.work_item, a runtime.work_caller, p_from text, p_recipients text[],
  p_ref_changed boolean)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
BEGIN
  INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id,
    source, trust)
  VALUES (runtime.plan_new_id(), a.agent_id, NULL, 'work_item.transitioned',
    jsonb_strip_nulls(jsonb_build_object(
      'itemId', p_item.id, 'userId', a.user_id, 'rev', p_item.rev, 'from', p_from,
      'to', p_item.state, 'actorAgentId', a.agent_id, 'actorTaskId', a.task_id,
      'recipientAgentIds', to_jsonb(p_recipients), 'refChanged', p_ref_changed,
      'taint', to_jsonb(a.labels), 'threadId', p_item.origin_thread_id)),
    now(), a.user_id, 'agent-runtime', 'system');
END $$;

CREATE OR REPLACE FUNCTION runtime.work_grant(
  p_item runtime.work_item, p_agent public.ulid, a runtime.work_caller, p_via text)
RETURNS void LANGUAGE sql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  INSERT INTO runtime.work_item_access (item_id, user_id, agent_id, granted_by_agent_id, via)
  SELECT p_item.id, p_item.user_id, p_agent, a.agent_id, p_via
  WHERE p_agent IS NOT NULL AND p_agent IS DISTINCT FROM p_item.owner_agent_id
    AND p_agent IS DISTINCT FROM p_item.assigner_agent_id
  ON CONFLICT (item_id, agent_id) DO NOTHING
$$;

CREATE OR REPLACE FUNCTION runtime.work_args_item_ok(p jsonb, p_allowed text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime AS $$
  SELECT coalesce(runtime.work_args_ok(p, p_allowed) AND runtime.work_ulid_ok(p->'item')
    AND (NOT (p ? 'expect_rev') OR runtime.work_rev_ok(p->'expect_rev')), false)
$$;

CREATE OR REPLACE FUNCTION runtime.work_item_state(
  p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  a runtime.work_caller := runtime.work_actor(p_task_id, p_tainted);
  v_to text := p_args->>'to';
  v_item runtime.work_item;
  v_from text;
  v_wait public.ulid;
BEGIN
  IF NOT coalesce((runtime.work_args_item_ok(p_args, ARRAY['item', 'to', 'waiting_on', 'expect_rev'])
      AND jsonb_typeof(p_args->'to') = 'string'
      AND v_to IN ('open', 'in_progress', 'waiting', 'blocked', 'done')
      AND (NOT (p_args ? 'waiting_on') OR (runtime.work_ulid_ok(p_args->'waiting_on')
        AND v_to IN ('waiting', 'blocked') AND (p_args->>'waiting_on') <> a.agent_id))), false) THEN
    RAISE EXCEPTION 'work_item_invalid';
  END IF;
  v_item := runtime.work_load((p_args->>'item')::public.ulid, a, true);
  IF p_args ? 'expect_rev' AND (p_args->>'expect_rev')::integer <> v_item.rev THEN
    RAISE EXCEPTION 'work_item_rev_mismatch';
  END IF;
  IF NOT runtime.work_edge_ok(v_item.state, v_to) THEN RAISE EXCEPTION 'work_item_bad_transition'; END IF;
  IF NOT runtime.work_may_move(v_item, a.agent_id, v_to) THEN RAISE EXCEPTION 'work_item_not_allowed'; END IF;
  IF p_args ? 'waiting_on' THEN
    v_wait := p_args->>'waiting_on';
    IF v_wait = v_item.owner_agent_id THEN RAISE EXCEPTION 'work_item_invalid'; END IF;
    IF NOT runtime.work_agent_live(v_wait) THEN RAISE EXCEPTION 'work_item_agent_unknown'; END IF;
  ELSIF v_to IN ('waiting', 'blocked') AND v_item.state IN ('waiting', 'blocked') THEN
    v_wait := v_item.waiting_on_agent_id;
  END IF;
  v_from := v_item.state;
  UPDATE runtime.work_item SET state = v_to, rev = rev + 1, updated_at = now(),
    tainted = tainted OR a.tainted, waiting_on_agent_id = v_wait,
    done_at = CASE WHEN v_to = 'done' THEN now() END,
    done_by_agent_id = CASE WHEN v_to = 'done' THEN a.agent_id END
  WHERE id = v_item.id AND user_id = a.user_id
  RETURNING * INTO v_item;
  PERFORM runtime.work_grant(v_item, v_wait, a, 'waiting_on');
  PERFORM runtime.work_emit(v_item, a, v_from, runtime.work_recipients(CASE v_to
    WHEN 'waiting' THEN ARRAY[v_item.waiting_on_agent_id::text]
    WHEN 'in_progress' THEN CASE WHEN a.agent_id <> v_item.owner_agent_id
      THEN ARRAY[v_item.owner_agent_id::text] ELSE '{}'::text[] END
    WHEN 'blocked' THEN ARRAY[v_item.assigner_agent_id::text, v_item.waiting_on_agent_id::text]
    WHEN 'done' THEN ARRAY[v_item.owner_agent_id::text, v_item.assigner_agent_id::text]
    ELSE '{}'::text[] END, a.agent_id), false);
  RETURN jsonb_build_object('item', runtime.work_item_json(v_item, 0));
END $$;

CREATE OR REPLACE FUNCTION runtime.work_item_handoff(
  p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  a runtime.work_caller := runtime.work_actor(p_task_id, p_tainted);
  v_state text := coalesce(p_args->>'state', 'open');
  v_item runtime.work_item;
  v_old runtime.work_item;
  v_agent public.ulid;
BEGIN
  IF NOT coalesce((runtime.work_args_item_ok(p_args, ARRAY['item', 'agent', 'state', 'expect_rev'])
      AND runtime.work_ulid_ok(p_args->'agent')
      AND (NOT (p_args ? 'state') OR (jsonb_typeof(p_args->'state') = 'string'
        AND v_state IN ('open', 'in_progress')))), false) THEN
    RAISE EXCEPTION 'work_item_invalid';
  END IF;
  v_old := runtime.work_load((p_args->>'item')::public.ulid, a, true);
  IF p_args ? 'expect_rev' AND (p_args->>'expect_rev')::integer <> v_old.rev THEN
    RAISE EXCEPTION 'work_item_rev_mismatch';
  END IF;
  IF v_old.owner_agent_id <> a.agent_id THEN RAISE EXCEPTION 'work_item_not_allowed'; END IF;
  IF v_old.state = 'done' THEN RAISE EXCEPTION 'work_item_done'; END IF;
  v_agent := p_args->>'agent';
  IF v_agent = a.agent_id THEN RAISE EXCEPTION 'work_item_invalid'; END IF;
  IF NOT runtime.work_agent_live(v_agent) THEN RAISE EXCEPTION 'work_item_agent_unknown'; END IF;
  UPDATE runtime.work_item SET owner_agent_id = v_agent, state = v_state, rev = rev + 1,
    assigner_agent_id = CASE WHEN v_old.assigner_agent_id = v_agent THEN NULL
      ELSE coalesce(v_old.assigner_agent_id, a.agent_id) END,
    tainted = tainted OR a.tainted, waiting_on_agent_id = NULL, updated_at = now()
  WHERE id = v_old.id AND user_id = a.user_id
  RETURNING * INTO v_item;
  DELETE FROM runtime.work_item_access x
    WHERE x.item_id = v_item.id AND x.user_id = a.user_id AND x.agent_id = v_agent;
  INSERT INTO runtime.work_item_access (item_id, user_id, agent_id, granted_by_agent_id, via)
  VALUES (v_item.id, a.user_id, a.agent_id, a.agent_id, 'handoff')
  ON CONFLICT (item_id, agent_id) DO NOTHING;
  PERFORM runtime.work_emit(v_item, a, v_old.state,
    runtime.work_recipients(ARRAY[v_agent::text], a.agent_id), false);
  RETURN jsonb_build_object('item', runtime.work_item_json(v_item, 0));
END $$;

CREATE OR REPLACE FUNCTION runtime.work_item_update(
  p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  a runtime.work_caller := runtime.work_actor(p_task_id, p_tainted);
  v_ref jsonb := nullif(p_args->'ref', 'null'::jsonb);
  v_item runtime.work_item;
BEGIN
  IF NOT coalesce((runtime.work_args_item_ok(p_args, ARRAY['item', 'ref', 'expect_rev'])
      AND p_args ? 'ref' AND (v_ref IS NULL OR runtime.work_ref_arg_ok(v_ref))), false) THEN
    RAISE EXCEPTION 'work_item_invalid';
  END IF;
  v_item := runtime.work_load((p_args->>'item')::public.ulid, a, true);
  IF p_args ? 'expect_rev' AND (p_args->>'expect_rev')::integer <> v_item.rev THEN
    RAISE EXCEPTION 'work_item_rev_mismatch';
  END IF;
  IF v_item.owner_agent_id <> a.agent_id THEN RAISE EXCEPTION 'work_item_not_allowed'; END IF;
  IF v_item.state = 'done' THEN RAISE EXCEPTION 'work_item_done'; END IF;
  IF v_item.ref_kind IS NOT DISTINCT FROM (v_ref->>'kind')
     AND v_item.ref_value IS NOT DISTINCT FROM (v_ref->>'value') THEN
    RETURN jsonb_build_object('item', runtime.work_item_json(v_item, 0));
  END IF;
  UPDATE runtime.work_item SET rev = rev + 1, updated_at = now(), tainted = tainted OR a.tainted,
    ref_kind = v_ref->>'kind', ref_value = v_ref->>'value',
    ref_source = CASE WHEN v_ref IS NULL THEN NULL ELSE 'self' END,
    ref_set_by_agent_id = CASE WHEN v_ref IS NULL THEN NULL ELSE a.agent_id END,
    ref_set_at = CASE WHEN v_ref IS NULL THEN NULL ELSE now() END
  WHERE id = v_item.id AND user_id = a.user_id
  RETURNING * INTO v_item;
  PERFORM runtime.work_emit(v_item, a, v_item.state, runtime.work_recipients(
    ARRAY[v_item.waiting_on_agent_id::text, v_item.owner_agent_id::text], a.agent_id), true);
  RETURN jsonb_build_object('item', runtime.work_item_json(v_item, 0));
END $$;

CREATE OR REPLACE FUNCTION runtime.work_item_snapshot(p_item public.ulid, p_recipient public.ulid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v runtime.work_item;
  v_role text;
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
  RETURN runtime.work_item_json(v, 20) || jsonb_build_object('role', v_role,
    'tainted', v.tainted OR EXISTS (SELECT 1 FROM runtime.work_item_fact f
      WHERE f.item_id = v.id AND f.user_id = v.user_id AND f.tainted));
END $$;

DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'runtime'::regnamespace
      AND p.proname IN ('work_edge_ok', 'work_may_move', 'work_recipients', 'work_emit',
        'work_grant', 'work_args_item_ok', 'work_item_state', 'work_item_handoff',
        'work_item_update', 'work_item_snapshot')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO runtime_owner', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION runtime.work_item_state(public.ulid, jsonb, boolean)
  TO agent_worker_work_item;
GRANT EXECUTE ON FUNCTION runtime.work_item_handoff(public.ulid, jsonb, boolean)
  TO agent_worker_work_item;
GRANT EXECUTE ON FUNCTION runtime.work_item_update(public.ulid, jsonb, boolean)
  TO agent_worker_work_item;
GRANT EXECUTE ON FUNCTION runtime.work_item_snapshot(public.ulid, public.ulid) TO runtime_service;

DROP POLICY IF EXISTS runtime_owner_insert_types ON event_log.event;
CREATE POLICY runtime_owner_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO runtime_owner
  WITH CHECK (
    current_user <> 'runtime_owner'
    OR (type = 'work_item.transitioned' AND trust = 'system' AND source = 'agent-runtime')
    OR (type = 'room.deleted' AND trust = 'system' AND source = 'platform-api')
  );

DROP POLICY IF EXISTS registry_owner_no_work_item_event ON event_log.event;
CREATE POLICY registry_owner_no_work_item_event ON event_log.event
  AS RESTRICTIVE FOR INSERT TO registry_owner
  WITH CHECK (current_user <> 'registry_owner' OR type <> 'work_item.transitioned');

DROP POLICY IF EXISTS runtime_subscriber_read ON event_log.event;
CREATE POLICY runtime_subscriber_read ON event_log.event
  FOR SELECT TO runtime_service
  USING (
    type IN (
      'message.received',
      'agent.message',
      'agent.reply',
      'task.failed',
      'approval.decided',
      'room.pause_resumed',
      'computer.control_changed',
      'agent.deleted',
      'computer.keep_awake_check_due',
      'task.cancel_requested',
      'computer.wake_fired',
      'computer.programs_restored',
      'question.answered',
      'work_item.transitioned'
    )
  );

DROP POLICY IF EXISTS scheduler_subscriber_read ON event_log.event;
CREATE POLICY scheduler_subscriber_read ON event_log.event
  FOR SELECT TO scheduler_service
  USING (
    type = 'trigger.fired'
    OR (
      type NOT LIKE 'policy.%'
      AND type NOT IN (
        'message.received',
        'task.created',
        'task.completed',
        'task.failed',
        'task.cancelled',
        'task.cancel_requested',
        'step.model_call',
        'agent.reply',
        'approval.requested',
        'approval.decided',
        'trigger.fired',
        'routine.run.skipped',
        'agent.message',
        'agent.message.dropped',
        'room.wake_capped',
        'room.mention_ignored',
        'room.no_target',
        'room.pause_resumed',
        'room.lead_changed',
        'agent_wake.event_abandoned',
        'tool.outcome',
        'tool.started',
        'task.feedback',
        'brain.lesson_served',
        'account.approved',
        'account.rejected',
        'question.asked',
        'question.answered',
        'question.expired',
        'work_item.transitioned'
      )
    )
  );
