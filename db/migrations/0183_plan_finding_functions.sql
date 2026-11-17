-- Owning component: operational-store (the plan function finding, and what a reviewer may read
-- of its plan; additive, idempotent).
-- Built on the helpers of 0179 to 0182. The lead closes a review finding only here: with words
-- (resolve) or by turning it into a task of the plan (fix_task). A blocking finding the lead
-- resolves with words needs the user's acknowledgement before the plan ships; no agent function
-- sets acked_at.
-- 1. Helpers: plain functions owned by runtime_owner, EXECUTE granted to nobody.
-- 2. runtime.plan_finding_set, EXECUTE only for agent_worker_plan.
-- 3. plan_show, plan_show_brief and plan_show_findings of 0181, replaced: a reviewer reads the
--    summary, the brief of any task, the findings and the checks of its own plan, never `next`;
--    the findings view also returns the plan's last reviews.
-- Every function calls plan_actor first and uses its `tainted`, never p_tainted itself. A row into
-- which a call writes model text is marked tainted when that value is true; no flag is cleared.
-- A refusal is RAISE EXCEPTION (SQLSTATE P0001) whose message is exactly one plan error code.
-- Lock order: the runtime.plan row FOR UPDATE, then its finding rows; never a finding row first.

-- 1. Helpers. The findings p_ids names on p_plan, each locked after the plan row: 1..40 distinct
-- ids of findings of this plan ('plan_invalid'), every one open ('plan_finding_state'). Returns
-- whether any of them is tainted.
CREATE OR REPLACE FUNCTION runtime.plan_finding_lock(p_plan runtime.plan, p_ids jsonb)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  max_ids constant integer := 40; -- PLAN_MAX_IDS of the plan contract.
  v_ids text[];
  v_found integer;
  v_open integer;
  v_tainted boolean;
BEGIN
  IF NOT coalesce(CASE WHEN jsonb_typeof(p_ids) = 'array'
       THEN jsonb_array_length(p_ids) BETWEEN 1 AND max_ids
         AND NOT jsonb_path_exists(p_ids, '$[*] ? (@.type() != "string")') END, false) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  SELECT array_agg(DISTINCT x) INTO v_ids FROM jsonb_array_elements_text(p_ids) x;
  PERFORM 1 FROM runtime.plan_finding f
  WHERE f.plan_id = p_plan.id AND f.user_id = p_plan.user_id AND f.id::text = ANY (v_ids)
  ORDER BY f.id FOR UPDATE;
  SELECT count(*), count(*) FILTER (WHERE f.status = 'open'), coalesce(bool_or(f.tainted), false)
    INTO v_found, v_open, v_tainted
  FROM runtime.plan_finding f
  WHERE f.plan_id = p_plan.id AND f.user_id = p_plan.user_id AND f.id::text = ANY (v_ids);
  IF cardinality(v_ids) <> jsonb_array_length(p_ids) OR v_found <> cardinality(v_ids) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  IF v_open <> v_found THEN RAISE EXCEPTION 'plan_finding_state'; END IF;
  RETURN v_tainted;
END $$;

-- Op fix_task: one new task (a TASK_ITEM, as plan_create takes) of p_plan, with p_tainted, under
-- the caps and refusals of plan_put_tasks. A task change needs the approval again.
CREATE OR REPLACE FUNCTION runtime.plan_finding_fix(
  p_plan runtime.plan, p_task jsonb, p_tainted boolean)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
BEGIN
  PERFORM runtime.plan_put_tasks(p_plan.id, p_plan.user_id, jsonb_build_array(p_task), p_tainted);
  UPDATE runtime.plan SET approved_at = CASE WHEN approval_required THEN NULL ELSE approved_at END
  WHERE id = p_plan.id AND user_id = p_plan.user_id;
END $$;

-- 2. plan_finding_set -> {plan, findings: [{id, status}]}: the `finding` action. The lead closes
-- open findings of an open plan: op resolve with a reason, or op fix_task with one new task.
CREATE OR REPLACE FUNCTION runtime.plan_finding_set(
  p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, p_tainted);
  v_plan runtime.plan;
  v_op text := p_args->>'op';
  v_taint boolean;
BEGIN
  IF a.sub_agent_id IS NOT NULL THEN RAISE EXCEPTION 'plan_lead_only'; END IF;
  v_plan := runtime.plan_load(runtime.plan_arg_id(p_args), a, true);
  IF v_plan.status <> 'open' THEN RAISE EXCEPTION 'plan_not_open'; END IF;
  IF NOT coalesce(CASE v_op WHEN 'resolve' THEN runtime.plan_text_ok(p_args->'reason', 4000)
       WHEN 'fix_task' THEN jsonb_typeof(p_args->'task') = 'object' END, false) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  v_taint := runtime.plan_finding_lock(v_plan, p_args->'ids') OR a.tainted;
  IF v_op = 'resolve' THEN
    UPDATE runtime.plan_finding f SET status = 'resolved', resolution_reason = p_args->>'reason',
      ack_required = f.severity = 'blocking', tainted = f.tainted OR a.tainted
    WHERE f.plan_id = v_plan.id AND f.user_id = a.user_id
      AND f.id::text IN (SELECT jsonb_array_elements_text(p_args->'ids'));
  ELSE
    PERFORM runtime.plan_finding_fix(v_plan, p_args->'task', v_taint);
    UPDATE runtime.plan_finding f SET status = 'fix_task', fix_task_id = p_args->'task'->>'id',
      tainted = f.tainted OR a.tainted
    WHERE f.plan_id = v_plan.id AND f.user_id = a.user_id
      AND f.id::text IN (SELECT jsonb_array_elements_text(p_args->'ids'));
  END IF;
  RETURN jsonb_build_object('plan', runtime.plan_summary(v_plan.id),
    'findings', (SELECT jsonb_agg(jsonb_build_object('id', f.id, 'status', f.status) ORDER BY f.id)
      FROM runtime.plan_finding f WHERE f.plan_id = v_plan.id AND f.user_id = a.user_id
        AND f.id::text IN (SELECT jsonb_array_elements_text(p_args->'ids'))));
END $$;

-- 3. Reads. View brief: every stored field of the tasks in p_ids (at most 10, else 'plan_cap'), or
-- of the `next` tasks. A sub-agent reads only the task it was spawned for; a reviewer any task of
-- its plan, and without ids the first 10 by wave and position.
CREATE OR REPLACE FUNCTION runtime.plan_show_brief(
  p runtime.plan, a runtime.plan_caller, p_ids jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
DECLARE v_ids text[]; v_own jsonb := jsonb_build_array(a.sub_plan_task_id);
BEGIN
  IF a.sub_agent_id IS NOT NULL AND a.review_id IS NULL THEN
    IF a.sub_plan_task_id IS NULL OR coalesce(p_ids, v_own) IS DISTINCT FROM v_own THEN
      RAISE EXCEPTION 'plan_task_not_yours';
    END IF;
    v_ids := ARRAY[a.sub_plan_task_id];
  ELSIF p_ids IS NULL AND a.review_id IS NOT NULL THEN
    SELECT coalesce(array_agg(f.id), '{}') INTO v_ids
    FROM (SELECT t.id FROM runtime.plan_task t WHERE t.plan_id = p.id AND t.user_id = p.user_id
          ORDER BY t.wave, t.position, t.id LIMIT 10) f;
  ELSIF p_ids IS NULL THEN
    v_ids := runtime.plan_next_ids(p);
  ELSE
    IF jsonb_path_exists(p_ids, '$[10]') THEN RAISE EXCEPTION 'plan_cap'; END IF;
    v_ids := runtime.plan_task_ids(p, p_ids, '{open,started,blocked,done}');
  END IF;
  RETURN (SELECT jsonb_build_object('tasks', coalesce(jsonb_agg(to_jsonb(t) - 'user_id'
      ORDER BY t.wave, t.position, t.id), '[]'::jsonb),
    'tainted', coalesce(bool_or(t.tainted), false))
    FROM runtime.plan_task t
    WHERE t.plan_id = p.id AND t.user_id = p.user_id AND t.id = ANY (v_ids));
END $$;

-- View findings: the review findings of the plan, oldest first, each with whether it is
-- acknowledged, and the plan's last 5 reviews, newest first. A running review whose reviewer row
-- no longer runs is shown as failed.
CREATE OR REPLACE FUNCTION runtime.plan_show_findings(p runtime.plan) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public AS $$
  SELECT jsonb_build_object('findings', f.list, 'reviews', r.list,
    'tainted', f.tainted OR r.tainted)
  FROM (SELECT coalesce(jsonb_agg((to_jsonb(x) - 'user_id')
          || jsonb_build_object('acked', x.acked_at IS NOT NULL) ORDER BY x.created_at, x.id),
          '[]'::jsonb) AS list, coalesce(bool_or(x.tainted), false) AS tainted
        FROM runtime.plan_finding x WHERE x.plan_id = p.id AND x.user_id = p.user_id) f,
    (SELECT coalesce(jsonb_agg(jsonb_build_object('id', y.id, 'commit_sha', y.commit_sha,
          'base_sha', y.base_sha, 'status', CASE WHEN y.status = 'running' AND NOT EXISTS (
            SELECT 1 FROM runtime.sub_agent s WHERE s.id = y.sub_agent_id
              AND s.user_id = y.user_id AND s.status = 'running') THEN 'failed' ELSE y.status END,
          'verdict', y.verdict, 'summary', y.summary, 'recorded_at', y.recorded_at)
          ORDER BY y.created_at DESC, y.id DESC), '[]'::jsonb) AS list,
        coalesce(bool_or(y.tainted), false) AS tainted
      FROM (SELECT z.* FROM runtime.plan_review z WHERE z.plan_id = p.id AND z.user_id = p.user_id
            ORDER BY z.created_at DESC, z.id DESC LIMIT 5) y) r
$$;

-- plan_show -> {view, ..., tainted}. VOLATILE: plan_load records the link of the reading task.
-- A lead that names nothing gets the list, and with a repo key the plan of that key that is not
-- shipped or abandoned. A sub-agent reads the summary and the brief of its own task, no more; a
-- reviewer reads the summary, the brief, the findings and the checks of its plan.
CREATE OR REPLACE FUNCTION runtime.plan_show(p_task_id public.ulid, p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, false);
  v_plan runtime.plan := runtime.plan_named(a, p_args);
  v_view text := coalesce(p_args->>'view', 'summary');
  v_id public.ulid;
  r jsonb;
BEGIN
  IF v_plan.id IS NULL AND NOT coalesce(p_args ? 'repo_key', false) THEN
    RETURN runtime.plan_show_list(a);
  ELSIF v_plan.id IS NULL THEN
    SELECT p.id INTO v_id FROM runtime.plan p WHERE p.user_id = a.user_id
      AND p.agent_id = a.agent_id AND p.repo_key = p_args->>'repo_key'
      AND p.status NOT IN ('shipped', 'abandoned');
    IF v_id IS NULL THEN RAISE EXCEPTION 'plan_not_found'; END IF;
    v_plan := runtime.plan_load(v_id, a, false);
  END IF;
  IF a.sub_agent_id IS NOT NULL AND v_view NOT IN ('summary', 'brief')
     AND (a.review_id IS NULL OR v_view NOT IN ('findings', 'checks')) THEN
    RAISE EXCEPTION 'plan_lead_only';
  END IF;
  r := CASE v_view WHEN 'summary' THEN runtime.plan_show_summary(v_plan)
    WHEN 'next' THEN runtime.plan_show_next(v_plan)
    WHEN 'brief' THEN runtime.plan_show_brief(v_plan, a, p_args->'ids')
    WHEN 'findings' THEN runtime.plan_show_findings(v_plan)
    WHEN 'checks' THEN runtime.plan_show_checks(v_plan) END;
  IF r IS NULL THEN RAISE EXCEPTION 'plan_invalid'; END IF;
  RETURN jsonb_build_object('view', v_view) || r || jsonb_build_object('tainted',
    v_plan.tainted OR coalesce((r->>'tainted')::boolean, false));
END $$;

-- Ownership and grants: every function is owned by runtime_owner and closed to PUBLIC.
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'runtime'::regnamespace
      AND p.proname IN ('plan_finding_lock', 'plan_finding_fix', 'plan_finding_set',
        'plan_show_brief', 'plan_show_findings', 'plan_show')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO runtime_owner', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION runtime.plan_finding_set(public.ulid, jsonb, boolean)
  TO agent_worker_plan;
GRANT EXECUTE ON FUNCTION runtime.plan_show(public.ulid, jsonb) TO agent_worker_plan;
