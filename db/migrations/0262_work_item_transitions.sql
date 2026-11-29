-- Owning component: operational-store (work-item transition functions, the transition event and
-- its read and insert policies; additive, idempotent). ADR 0003 WP2b, on top of 0261.
-- 1. runtime.work_item_state, _handoff and _update: worker functions (EXECUTE only for
--    agent_worker_work_item), shaped like the plan functions (0179). Each one derives the caller
--    with runtime.work_actor (0261), locks the item with runtime.work_load, bumps rev and appends
--    the event work_item.transitioned in the same transaction. A refusal is RAISE EXCEPTION whose
--    message is one code: work_item_task_unknown, work_item_lead_only, work_item_invalid,
--    work_item_not_found (also for an item the caller may not see), work_item_not_allowed (a
--    party that may not make this change), work_item_bad_transition (an edge that does not exist),
--    work_item_rev_mismatch (expect_rev is not the current rev), work_item_done (a done item
--    cannot be handed over or updated), work_item_agent_unknown.
-- 2. runtime.work_item_snapshot(item, recipient): the item as a woken agent's prompt shows it, for
--    the WP4 subscriber. EXECUTE for runtime_service only, never the worker.
-- 3. Event type work_item.transitioned. It is appended by the functions above as runtime_owner,
--    which already holds INSERT on event_log.event (0051). Three policy changes (ADR 0003,
--    finding 4):
--    a. runtime_owner_insert_types, AS RESTRICTIVE: an insert made as runtime_owner may only be
--       work_item.transitioned (trust system, source agent-runtime) or room.deleted (trust
--       system, source platform-api, runtime.purge_room, 0051). Without it any runtime_owner
--       definer function could append an event of any type and trust in its tenant, because the
--       permissive tenant_isolation policy admits every same-tenant insert. Never copy
--       registry_owner_insert_types (0136): it is AS PERMISSIVE and restricts nothing. A policy
--       TO runtime_owner also binds every role that inherits it, and the migrator role does
--       (0001), as do the test fixtures that seed events through it; the first branch of the
--       check, current_user <> 'runtime_owner', leaves those roles as they were (the pattern of
--       task_principal_lookup, 0010). A definer function runs with current_user runtime_owner,
--       so it is held to the two types.
--    b. runtime_subscriber_read: re-created from its newest definition (0240) with every type kept
--       and work_item.transitioned added.
--    c. scheduler_subscriber_read: re-created from its newest definition (0235) with
--       work_item.transitioned added to the hidden list, because the type is platform-internal
--       and no trigger may fire on it (0110).
-- Locks: DROP POLICY / CREATE POLICY take an ACCESS EXCLUSIVE lock on event_log.event until this
-- migration commits; nothing else here touches it, so it is short, and lock_timeout bounds the
-- wait (on a timeout the transaction rolls back and the next migrate run retries the file).
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

-- Helpers. Whether the state graph has the edge: open to every other state; in_progress and
-- waiting to every other state; blocked to everything but itself; done only back to open.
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

-- Whether `p_agent` may move the item to `p_to`. The owner may take any edge, but to done only
-- when there is no distinct assigner (the assigner confirms done). The assigner may go to open or
-- blocked, and to done only from `waiting` on itself: the owner proposed done by waiting on it
-- (ADR 0003, Done). Without that condition an owner could hand the item off, become the assigner
-- and confirm its own work. Any other party may only move a waiting item that waits on it to
-- in_progress.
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

-- The distinct agents of p_candidates in order, without NULL and without the actor; at most 3
-- (an item has an owner, an assigner and one agent it waits on). The caller is never a recipient.
CREATE OR REPLACE FUNCTION runtime.work_recipients(p_candidates text[], p_actor public.ulid)
RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT coalesce((SELECT array_agg(s.x ORDER BY s.n) FROM (
    SELECT u.x, min(u.n) AS n FROM unnest(p_candidates) WITH ORDINALITY AS u(x, n)
    WHERE u.x IS NOT NULL AND u.x <> p_actor::text GROUP BY u.x ORDER BY min(u.n) LIMIT 3) s),
    '{}'::text[])
$$;

-- Appends work_item.transitioned for the item as it is now (rev already bumped). The payload holds
-- ids, states and taint labels only, never item text: itemId, userId, rev, from, to,
-- actorAgentId, actorTaskId, recipientAgentIds (at most 3), refChanged and taint (the round's
-- labels, for the wake), plus threadId, the origin thread of the item when it has one (ADR 0003
-- finding 4: the subscriber reads a task's thread from the event payload). Trust 'system' and
-- source 'agent-runtime' are what the runtime_owner insert policy below pins; who acted is in the
-- payload (actorAgentId), and the subscriber, not this event, makes the woken task untrusted.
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

-- Adds the agent to the item's access rows unless it is the owner or the assigner (columns of the
-- item, no row) or already has one.
CREATE OR REPLACE FUNCTION runtime.work_grant(
  p_item runtime.work_item, p_agent public.ulid, a runtime.work_caller, p_via text)
RETURNS void LANGUAGE sql SET search_path = pg_catalog, runtime, public, pg_temp AS $$
  INSERT INTO runtime.work_item_access (item_id, user_id, agent_id, granted_by_agent_id, via)
  SELECT p_item.id, p_item.user_id, p_agent, a.agent_id, p_via
  WHERE p_agent IS NOT NULL AND p_agent IS DISTINCT FROM p_item.owner_agent_id
    AND p_agent IS DISTINCT FROM p_item.assigner_agent_id
  ON CONFLICT (item_id, agent_id) DO NOTHING
$$;

-- Common argument checks of the three functions: allowed keys, a valid item id and, when given,
-- a valid expect_rev.
CREATE OR REPLACE FUNCTION runtime.work_args_item_ok(p jsonb, p_allowed text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime AS $$
  SELECT coalesce(runtime.work_args_ok(p, p_allowed) AND runtime.work_ulid_ok(p->'item')
    AND (NOT (p ? 'expect_rev') OR runtime.work_rev_ok(p->'expect_rev')), false)
$$;

-- 1a. work_item_state {item, to, waiting_on?, expect_rev?} -> {item}. See the header for who may
-- take which edge. waiting_on (an agent of the user, not the owner and not the caller) is taken
-- only with to waiting or blocked and gives that agent an access row (via waiting_on). A move
-- between waiting and blocked that names none keeps the agent already waited on; any other move
-- clears it. Moving to done records done_at and done_by; leaving done
-- clears them. rev goes up by one. Recipients of the event: to waiting the agent waited on; to
-- in_progress by a non-owner the owner; to blocked the assigner and the agent waited on; to done
-- the owner and the assigner; never the caller.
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

-- 1b. work_item_handoff {item, agent, state?, expect_rev?} -> {item}. The owner only. The agent
-- (live, of the user, not the owner) becomes the owner and the old owner gets an access row (via
-- handoff). The assigner: an item with none gets the old owner; a distinct existing assigner is
-- kept (whoever assigned the work keeps the right to confirm it done, and the owner cannot swap
-- itself in as the confirmer); when the agent is the old assigner, the item has no assigner
-- afterwards. waiting_on is cleared. state is open
-- (default) or in_progress. A done item is refused (work_item_done). rev goes up by one. The event
-- is addressed to the new owner.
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

-- 1c. work_item_update {item, ref, expect_rev?} -> {item}. The owner only. ref is {kind, value}
-- (checked by work_ref_ok, ref_source 'self', set by the caller) or null to clear the pin. A done
-- item is refused (work_item_done). A ref equal to the current one changes nothing: no rev bump
-- and no event. Otherwise rev goes up by one and the event has refChanged true, addressed to the
-- agent the item waits on and to the owner (the caller is never a recipient, so only the former
-- when the owner calls).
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

-- 2. work_item_snapshot(item, recipient): the item as the prompt of a woken agent shows it, or NULL
-- when the item does not exist in the caller's tenant (app.user_id) or the recipient is no party
-- to it (owner, assigner, the agent it waits on, or an access row). The newest 20 facts, with
-- stale and taint as work_item_json computes them, the recipient's role and `tainted`: the item or
-- any fact is tainted, so the subscriber marks the recipient tainted. Read-only. For the runtime's
-- subscriber (runtime_service); the worker has no EXECUTE.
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

-- Ownership and grants.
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

-- 3a. What runtime_owner may append: only the two event types its definer functions write.
DROP POLICY IF EXISTS runtime_owner_insert_types ON event_log.event;
CREATE POLICY runtime_owner_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO runtime_owner
  WITH CHECK (
    current_user <> 'runtime_owner'
    OR (type = 'work_item.transitioned' AND trust = 'system' AND source = 'agent-runtime')
    OR (type = 'room.deleted' AND trust = 'system' AND source = 'platform-api')
  );

-- 3a'. registry_owner may not append work_item.transitioned. Its own insert policy (0136) is
-- PERMISSIVE, so the tenant policy already admits any same-tenant row it inserts; this RESTRICTIVE
-- policy closes the one type the runtime wakes agents on. The migrator inherits registry_owner,
-- so the first branch leaves it alone.
DROP POLICY IF EXISTS registry_owner_no_work_item_event ON event_log.event;
CREATE POLICY registry_owner_no_work_item_event ON event_log.event
  AS RESTRICTIVE FOR INSERT TO registry_owner
  WITH CHECK (current_user <> 'registry_owner' OR type <> 'work_item.transitioned');

-- 3b. runtime_subscriber_read: the definition of 0240 with work_item.transitioned added.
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

-- 3c. scheduler_subscriber_read: the definition of 0235 with work_item.transitioned hidden.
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
