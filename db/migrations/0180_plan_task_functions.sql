-- Owning component: operational-store (the plan functions task_set, state and note; additive,
-- idempotent).
-- Built on the helpers of 0179. Two of these functions are the plan writes a sub-agent can reach:
-- plan_task_set (only its own task) and plan_note (only its own plan). A reviewer, a sub-agent
-- whose row carries a review, reaches neither; plan_state is for the lead alone.
-- 1. Helpers: plain functions owned by runtime_owner, EXECUTE granted to nobody.
-- 2. runtime.plan_task_set, runtime.plan_state and runtime.plan_note, EXECUTE only for
--    agent_worker_plan.
-- Every function calls plan_actor first and uses its `tainted`, never p_tainted itself. A row
-- into which a call writes model text is marked tainted when that value is true; no function sets
-- a tainted flag back to false.
-- A refusal is RAISE EXCEPTION (SQLSTATE P0001) whose message is exactly one plan error code.
-- Lock order: the advisory lock, then the runtime.plan row FOR UPDATE, then child rows.

-- 1. Helpers. The plan id of p_args, else 'plan_invalid'.
CREATE OR REPLACE FUNCTION runtime.plan_arg_id(p_args jsonb) RETURNS public.ulid
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, runtime, public AS $$
BEGIN
  IF NOT coalesce(p_args->>'plan' ~ '^[0-7][0-9A-HJKMNP-TV-Z]{25}$', false) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  RETURN (p_args->>'plan')::public.ulid;
END $$;

-- plan_task_set, op start: open or blocked tasks become started. The branch is the only model
-- text a start writes, so only a start with a branch marks the task rows.
CREATE OR REPLACE FUNCTION runtime.plan_task_start(
  p_plan runtime.plan, p_args jsonb, p_tainted boolean)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
DECLARE v_ids text[]; v_branch jsonb := p_args->'branch';
BEGIN
  IF p_plan.approval_required AND p_plan.approved_at IS NULL THEN
    RAISE EXCEPTION 'plan_needs_approval';
  END IF;
  IF v_branch IS NOT NULL AND NOT runtime.plan_text_ok(v_branch, 200) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  v_ids := runtime.plan_task_ids(p_plan, p_args->'ids', '{open,blocked}');
  IF EXISTS (SELECT 1 FROM runtime.plan_task t JOIN runtime.plan_task l
               ON l.plan_id = t.plan_id AND l.user_id = t.user_id
                 AND l.wave < t.wave AND l.status <> 'done'
             WHERE t.plan_id = p_plan.id AND t.user_id = p_plan.user_id AND t.id = ANY (v_ids)) THEN
    RAISE EXCEPTION 'plan_wave_not_ready';
  END IF;
  UPDATE runtime.plan_task t SET status = 'started', block_reason = NULL,
    branch = coalesce(v_branch #>> '{}', t.branch),
    tainted = t.tainted OR (v_branch IS NOT NULL AND coalesce(p_tainted, false)),
    updated_at = now()
  WHERE t.plan_id = p_plan.id AND t.user_id = p_plan.user_id AND t.id = ANY (v_ids);
END $$;

-- plan_task_set, op block: open or started tasks become blocked with the reason, and each gets an
-- attempt row with cause 'blocked' whose detail is the reason. Both rows hold the caller's text.
CREATE OR REPLACE FUNCTION runtime.plan_task_block(
  p_plan runtime.plan, p_args jsonb, p_tainted boolean)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
DECLARE v_ids text[]; v_reason text := p_args->>'reason';
BEGIN
  IF NOT runtime.plan_text_ok(p_args->'reason', 4000) THEN RAISE EXCEPTION 'plan_invalid'; END IF;
  v_ids := runtime.plan_task_ids(p_plan, p_args->'ids', '{open,started}');
  UPDATE runtime.plan_task t SET status = 'blocked', block_reason = v_reason,
    tainted = t.tainted OR coalesce(p_tainted, false), updated_at = now()
  WHERE t.plan_id = p_plan.id AND t.user_id = p_plan.user_id AND t.id = ANY (v_ids);
  INSERT INTO runtime.plan_attempt (plan_id, task_id, n, user_id, cause, detail, tainted)
  SELECT p_plan.id, i, (SELECT coalesce(max(x.n), 0) + 1 FROM runtime.plan_attempt x
      WHERE x.plan_id = p_plan.id AND x.user_id = p_plan.user_id AND x.task_id = i),
    p_plan.user_id, 'blocked', v_reason, coalesce(p_tainted, false)
  FROM unnest(v_ids) i;
END $$;

-- The statuses a plan may leave for the target `p_to` of plan_state; NULL for an unknown target.
CREATE OR REPLACE FUNCTION runtime.plan_state_from(p_to text) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE p_to
    WHEN 'pause' THEN '{open}'
    WHEN 'resume' THEN '{paused,needs_user}'
    WHEN 'needs_user' THEN '{open,paused}'
    WHEN 'abandon' THEN '{open,paused,needs_user,ready_to_ship,abandoned}'
    WHEN 'reopen' THEN '{shipped,abandoned,ready_to_ship}' END::text[]
$$;

-- 2. plan_task_set -> {plan}. The lead starts or blocks tasks of an open plan; a sub-agent only
-- the one task it was spawned for; a reviewer none.
CREATE OR REPLACE FUNCTION runtime.plan_task_set(
  p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, p_tainted);
  v_plan runtime.plan;
  v_ids jsonb := p_args->'ids';
BEGIN
  IF a.review_id IS NOT NULL THEN RAISE EXCEPTION 'plan_lead_only'; END IF;
  v_plan := runtime.plan_load(runtime.plan_arg_id(p_args), a, true);
  IF v_plan.status <> 'open' THEN RAISE EXCEPTION 'plan_not_open'; END IF;
  IF NOT coalesce(CASE WHEN jsonb_typeof(v_ids) = 'array'
       THEN jsonb_array_length(v_ids) BETWEEN 1 AND 40 END, false) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  IF a.sub_agent_id IS NOT NULL AND (a.sub_plan_task_id IS NULL
      OR v_ids IS DISTINCT FROM jsonb_build_array(a.sub_plan_task_id)) THEN
    RAISE EXCEPTION 'plan_task_not_yours';
  END IF;
  CASE p_args->>'op'
    WHEN 'start' THEN PERFORM runtime.plan_task_start(v_plan, p_args, a.tainted);
    WHEN 'block' THEN PERFORM runtime.plan_task_block(v_plan, p_args, a.tainted);
    ELSE RAISE EXCEPTION 'plan_invalid';
  END CASE;
  RETURN jsonb_build_object('plan', runtime.plan_summary(v_plan.id));
END $$;

-- plan_state -> {plan}. The lead moves the plan to `to`: pause, resume, needs_user, abandon or
-- reopen. The reason and the question are the caller's text in the plan row. Only a plan in
-- needs_user holds a question: every other target clears it. A reopen of a shipped or abandoned
-- plan adds an open plan, so it counts against the agent's cap: 'plan_limit' (0179). A reopen takes
-- the agent's limit lock (the key of runtime.plan_limit) before the plan row, as plan_create does.
CREATE OR REPLACE FUNCTION runtime.plan_state(p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, p_tainted);
  v_plan runtime.plan;
  v_to text := p_args->>'to';
BEGIN
  IF a.sub_agent_id IS NOT NULL THEN RAISE EXCEPTION 'plan_lead_only'; END IF;
  IF v_to = 'reopen' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('plans:' || a.user_id || ':' || a.agent_id, 0));
  END IF;
  v_plan := runtime.plan_load(runtime.plan_arg_id(p_args), a, true);
  IF runtime.plan_state_from(v_to) IS NULL
     OR (p_args->'reason' IS NOT NULL AND NOT runtime.plan_text_ok(p_args->'reason', 4000))
     OR (v_to = 'needs_user' AND NOT runtime.plan_text_ok(p_args->'question', 4000)) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  IF NOT v_plan.status = ANY (runtime.plan_state_from(v_to)) THEN
    RAISE EXCEPTION 'plan_not_open';
  END IF;
  IF v_to = 'reopen' AND v_plan.status IN ('shipped', 'abandoned') THEN
    PERFORM runtime.plan_limit(a, NULL);
  END IF;
  BEGIN
    UPDATE runtime.plan SET status = CASE v_to WHEN 'pause' THEN 'paused'
        WHEN 'abandon' THEN 'abandoned' WHEN 'needs_user' THEN 'needs_user' ELSE 'open' END,
      status_reason = p_args->>'reason',
      question = CASE WHEN v_to = 'needs_user' THEN p_args->>'question' END,
      tainted = tainted OR a.tainted, updated_at = now()
    WHERE id = v_plan.id AND user_id = a.user_id;
  EXCEPTION WHEN unique_violation THEN
    -- A reopen met the one-open-plan index: the repo key has another plan that is not closed.
    RAISE EXCEPTION 'plan_open_exists';
  END;
  RETURN jsonb_build_object('plan', runtime.plan_summary(v_plan.id));
END $$;

-- plan_note -> {id}. A note, or a decision with its kind, on a plan that is not abandoned. The
-- lead writes to its plans and a sub-agent to the plan it was spawned for; a reviewer to none.
-- The plan row is locked before the notes are counted, so concurrent notes cannot pass the cap.
CREATE OR REPLACE FUNCTION runtime.plan_note(p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, p_tainted);
  v_plan runtime.plan;
  v_kind text := coalesce(p_args->>'kind', 'note');
  v_decision text := p_args->>'decision_kind';
  v_id public.ulid := runtime.plan_new_id();
BEGIN
  IF a.review_id IS NOT NULL THEN RAISE EXCEPTION 'plan_lead_only'; END IF;
  v_plan := runtime.plan_load(runtime.plan_arg_id(p_args), a, true);
  IF v_plan.status = 'abandoned' THEN RAISE EXCEPTION 'plan_not_open'; END IF;
  IF NOT runtime.plan_text_ok(p_args->'text', 4000) OR v_kind NOT IN ('note', 'decision')
     OR (v_kind = 'decision' AND coalesce(v_decision NOT IN
       ('scope', 'design', 'dependency', 'test', 'risk', 'other'), true)) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  IF (SELECT count(*) FROM runtime.plan_note n
      WHERE n.plan_id = v_plan.id AND n.user_id = a.user_id) >= 100 THEN
    RAISE EXCEPTION 'plan_cap';
  END IF;
  INSERT INTO runtime.plan_note (id, plan_id, user_id, kind, decision_kind, text, task_id, tainted)
  VALUES (v_id, v_plan.id, a.user_id, v_kind, CASE WHEN v_kind = 'decision' THEN v_decision END,
    p_args->>'text', a.task_id, a.tainted);
  RETURN jsonb_build_object('id', v_id);
END $$;

-- Ownership and grants: every function is owned by runtime_owner and closed to PUBLIC.
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'runtime'::regnamespace
      AND p.proname IN ('plan_arg_id', 'plan_task_start', 'plan_task_block', 'plan_state_from',
        'plan_task_set', 'plan_state', 'plan_note')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO runtime_owner', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION runtime.plan_task_set(public.ulid, jsonb, boolean) TO agent_worker_plan;
GRANT EXECUTE ON FUNCTION runtime.plan_state(public.ulid, jsonb, boolean) TO agent_worker_plan;
GRANT EXECUTE ON FUNCTION runtime.plan_note(public.ulid, jsonb, boolean) TO agent_worker_plan;
