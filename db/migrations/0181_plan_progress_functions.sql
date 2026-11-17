-- Owning component: operational-store (the plan functions record_checks, ship, map and show;
-- additive, idempotent).
-- Built on the helpers of 0179 and 0180. plan_show and plan_map decide what a sub-agent and a
-- reviewer may read of a plan: a sub-agent reaches only the plan it was spawned for and must name
-- it, never a repo key and never the list; a reviewer reads no map.
-- 1. Helpers: plain functions owned by runtime_owner, EXECUTE granted to nobody.
-- 2. runtime.plan_record_checks, runtime.plan_ship, runtime.plan_map and runtime.plan_show,
--    EXECUTE only for agent_worker_plan.
-- Every function calls plan_actor first and uses its `tainted`, never p_tainted itself. A row into
-- which a call writes model text is marked tainted when that value is true. Every result of
-- plan_show and of a map read carries `tainted`: for a view of a plan it is the plan row's flag
-- OR the flag of any row the view returns.
-- A refusal is RAISE EXCEPTION (SQLSTATE P0001) whose message is exactly one plan error code.
-- Lock order: the key's advisory lock, the agent's limit lock, the plan row FOR UPDATE, child rows.

-- 1. Helpers. One check of a verify: a command, an integer exit code and, when given, a summary;
-- no other key.
CREATE OR REPLACE FUNCTION runtime.plan_check_ok(p jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime AS $$
  SELECT CASE WHEN jsonb_typeof(p) = 'object' AND p ?& ARRAY['command', 'exit_code'] THEN
    (SELECT bool_and(CASE e.key
        WHEN 'command' THEN runtime.plan_text_ok(e.value, 1000)
        WHEN 'exit_code' THEN jsonb_typeof(e.value) = 'number' AND e.value::text ~ '^-?[0-9]{1,9}$'
        WHEN 'summary' THEN runtime.plan_text_ok(e.value, 4000)
        ELSE false END) FROM jsonb_each(p) e)
  ELSE false END
$$;

-- The arguments of a verify: scope, wave, commit and 1..50 checks, else 'plan_invalid' or, above
-- 50 checks, 'plan_cap'.
CREATE OR REPLACE FUNCTION runtime.plan_checks_args(p_args jsonb) RETURNS void
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, runtime, public AS $$
DECLARE v_checks jsonb := p_args->'checks';
BEGIN
  IF NOT coalesce(jsonb_typeof(v_checks) = 'array' AND p_args->>'commit' ~ '^[0-9a-f]{40}$'
       AND (p_args->>'scope' = 'plan' OR (p_args->>'scope' = 'wave'
         AND jsonb_typeof(p_args->'wave') = 'number' AND (p_args->'wave')::text ~ '^[1-8]$')),
       false) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  IF jsonb_array_length(v_checks) > 50 THEN RAISE EXCEPTION 'plan_cap'; END IF;
  IF jsonb_array_length(v_checks) = 0 OR EXISTS (SELECT 1 FROM jsonb_array_elements(v_checks) e
       WHERE NOT runtime.plan_check_ok(e)) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
END $$;

-- The outcome of a verify on the started tasks p_ids: all done, or one more 'verify_failed'
-- attempt each (it holds no model text). Returns the result of plan_record_checks; escalate
-- counts only tasks left not done, so a pass never escalates on old failures.
CREATE OR REPLACE FUNCTION runtime.plan_checks_apply(
  p_plan runtime.plan, p_ids text[], p_passed boolean)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
DECLARE v_attempts jsonb;
BEGIN
  IF p_passed THEN
    UPDATE runtime.plan_task t SET status = 'done', updated_at = now()
    WHERE t.plan_id = p_plan.id AND t.user_id = p_plan.user_id AND t.id = ANY (p_ids);
  ELSE
    INSERT INTO runtime.plan_attempt (plan_id, task_id, n, user_id, cause)
    SELECT p_plan.id, i, (SELECT coalesce(max(x.n), 0) + 1 FROM runtime.plan_attempt x
        WHERE x.plan_id = p_plan.id AND x.user_id = p_plan.user_id AND x.task_id = i),
      p_plan.user_id, 'verify_failed'
    FROM unnest(p_ids) i;
  END IF;
  SELECT coalesce(jsonb_object_agg(i, (SELECT count(*) FROM runtime.plan_attempt x
      WHERE x.plan_id = p_plan.id AND x.user_id = p_plan.user_id AND x.task_id = i
        AND x.cause = 'verify_failed')), '{}'::jsonb) INTO v_attempts
  FROM unnest(p_ids) i;
  RETURN jsonb_build_object('passed', p_passed,
    'done', CASE WHEN p_passed THEN to_jsonb(p_ids) ELSE '[]'::jsonb END, 'attempts', v_attempts,
    'escalate', NOT p_passed AND jsonb_path_exists(v_attempts, '$.* ? (@ >= 3)'),
    'plan', runtime.plan_summary(p_plan.id));
END $$;

-- plan_ship without a result: the gates an open plan passes before it is ready to ship.
CREATE OR REPLACE FUNCTION runtime.plan_ship_gates(p_plan runtime.plan) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, runtime, public AS $$
BEGIN
  IF p_plan.status <> 'open' THEN RAISE EXCEPTION 'plan_not_open'; END IF;
  IF NOT coalesce((SELECT bool_and(t.status = 'done') FROM runtime.plan_task t
       WHERE t.plan_id = p_plan.id AND t.user_id = p_plan.user_id), false) THEN
    RAISE EXCEPTION 'plan_not_ready';
  END IF;
  IF EXISTS (SELECT 1 FROM runtime.plan_finding f
             WHERE f.plan_id = p_plan.id AND f.user_id = p_plan.user_id
               AND ((f.severity = 'blocking' AND f.status = 'open')
                 OR (f.ack_required AND f.acked_at IS NULL))) THEN
    RAISE EXCEPTION 'plan_finding_open';
  END IF;
  IF p_plan.approval_required AND p_plan.approved_at IS NULL THEN
    RAISE EXCEPTION 'plan_needs_approval';
  END IF;
END $$;

-- plan_ship with a result: what the lead reports for a ready_to_ship plan, stored. Every field
-- given is tested here, so no constraint of the plan row is ever the one that refuses: mode pr
-- needs an https pr_url with no credentials in it, push-only a pushed_sha, else 'plan_invalid'.
CREATE OR REPLACE FUNCTION runtime.plan_ship_result(
  p_plan runtime.plan, p_result jsonb, p_tainted boolean)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  v_url text := p_result->>'pr_url';
  v_number jsonb := p_result->'pr_number';
  v_sha text := p_result->>'pushed_sha';
BEGIN
  IF p_plan.status <> 'ready_to_ship' THEN RAISE EXCEPTION 'plan_not_open'; END IF;
  IF NOT coalesce(jsonb_typeof(p_result) = 'object'
       AND (p_result->'pr_url' IS NULL OR (runtime.plan_text_ok(p_result->'pr_url', 500)
         AND v_url ~ '^https://[^[:space:]"<>@/]+(/[^[:space:]"<>]*)?$'))
       AND (v_number IS NULL
         OR (jsonb_typeof(v_number) = 'number' AND v_number::text ~ '^[1-9][0-9]{0,8}$'))
       AND (p_result->'pushed_sha' IS NULL OR (jsonb_typeof(p_result->'pushed_sha') = 'string'
         AND v_sha ~ '^[0-9a-f]{40}$'))
       AND CASE p_plan.ship_mode WHEN 'pr' THEN v_url IS NOT NULL
         WHEN 'push-only' THEN v_sha IS NOT NULL WHEN 'local' THEN true END, false) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  UPDATE runtime.plan SET status = 'shipped', pr_url = v_url, pr_number = (v_number::text)::integer,
    pushed_sha = v_sha, tainted = tainted OR coalesce(p_tainted, false), updated_at = now()
  WHERE id = p_plan.id AND user_id = p_plan.user_id;
END $$;

-- The plan p_args names, loaded without a lock; NULL for a lead that names none. 'plan_invalid'
-- when both plan and repo_key are given. A sub-agent never uses repo_key and gets no shortcut to
-- its own plan: it names the plan, and plan_load decides.
CREATE OR REPLACE FUNCTION runtime.plan_named(a runtime.plan_caller, p_args jsonb)
RETURNS runtime.plan LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
BEGIN
  IF p_args ?& ARRAY['plan', 'repo_key'] THEN RAISE EXCEPTION 'plan_invalid'; END IF;
  IF p_args ? 'plan' THEN RETURN runtime.plan_load(runtime.plan_arg_id(p_args), a, false); END IF;
  IF a.sub_agent_id IS NOT NULL THEN
    RAISE EXCEPTION '%',
      CASE WHEN a.sub_plan_id IS NULL THEN 'plan_not_linked' ELSE 'plan_not_yours' END;
  END IF;
  RETURN NULL;
END $$;

-- plan_map, op read: the map of the caller's agent for the repo key, with its own taint.
CREATE OR REPLACE FUNCTION runtime.plan_map_read(a runtime.plan_caller, p_key text) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public AS $$
  SELECT coalesce((SELECT jsonb_build_object('map', m.map, 'updated_at', m.updated_at,
      'tainted', m.tainted) FROM runtime.repo_map m
    WHERE m.user_id = a.user_id AND m.agent_id = a.agent_id AND m.repo_key = p_key),
    jsonb_build_object('map', NULL, 'tainted', false))
$$;

-- plan_map, op write: the whole map is replaced, so the stored flag is the taint of this write.
-- A map under a new key counts against the agent's cap of repo maps: 'plan_limit' (0179).
CREATE OR REPLACE FUNCTION runtime.plan_map_write(a runtime.plan_caller, p_key text, p_map jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
DECLARE v_at timestamptz;
BEGIN
  IF jsonb_typeof(p_map) = 'string' AND char_length(p_map #>> '{}') > 65536 THEN
    RAISE EXCEPTION 'plan_cap';
  END IF;
  IF NOT runtime.plan_text_ok(p_map, 65536) THEN RAISE EXCEPTION 'plan_invalid'; END IF;
  PERFORM runtime.plan_limit(a, p_key);
  INSERT INTO runtime.repo_map (user_id, agent_id, repo_key, map, tainted)
  VALUES (a.user_id, a.agent_id, p_key, p_map #>> '{}', a.tainted)
  ON CONFLICT (user_id, agent_id, repo_key) DO UPDATE
    SET map = EXCLUDED.map, tainted = EXCLUDED.tainted, updated_at = now()
  RETURNING updated_at INTO v_at;
  RETURN jsonb_build_object('updated_at', v_at);
END $$;

-- The open tasks of the lowest wave that is not all done; every lower wave is done.
CREATE OR REPLACE FUNCTION runtime.plan_next_ids(p runtime.plan) RETURNS text[]
LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public AS $$
  SELECT coalesce(array_agg(t.id ORDER BY t.position, t.id), '{}')
  FROM runtime.plan_task t
  WHERE t.plan_id = p.id AND t.user_id = p.user_id AND t.status = 'open'
    AND t.wave = (SELECT min(w.wave) FROM runtime.plan_task w
                  WHERE w.plan_id = p.id AND w.user_id = p.user_id AND w.status <> 'done')
$$;

-- The views of plan_show. Each returns its part of the result and, as `tainted`, whether any row
-- it returns is tainted; plan_show ORs the plan row's flag in. The list: the agent's plans that
-- are not shipped or abandoned, newest first, at most 20.
CREATE OR REPLACE FUNCTION runtime.plan_show_list(a runtime.plan_caller) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public AS $$
  SELECT jsonb_build_object('view', 'list', 'plans', coalesce(jsonb_agg(jsonb_build_object(
      'id', l.id, 'repo_label', l.repo_label, 'status', l.status, 'question', l.question,
      'updated_at', l.updated_at) ORDER BY l.updated_at DESC, l.id DESC), '[]'::jsonb),
    'tainted', coalesce(bool_or(l.tainted), false))
  FROM (SELECT p.* FROM runtime.plan p
        WHERE p.user_id = a.user_id AND p.agent_id = a.agent_id
          AND p.status NOT IN ('shipped', 'abandoned')
        ORDER BY p.updated_at DESC, p.id DESC LIMIT 20) l
$$;

-- View summary: the plan summary with the plan's text and ship fields, and the last 20 notes and
-- decisions. The summary returns every task's title, so a tainted task taints it.
CREATE OR REPLACE FUNCTION runtime.plan_show_summary(p runtime.plan) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public AS $$
  SELECT jsonb_build_object('plan', runtime.plan_summary(p.id) || jsonb_build_object(
      'request', p.request, 'goal', p.goal, 'out_of_scope', p.out_of_scope,
      'assumptions', p.assumptions, 'impact', p.impact, 'pr_url', p.pr_url,
      'pr_number', p.pr_number, 'pushed_sha', p.pushed_sha, 'ship_mode', p.ship_mode),
    'notes', coalesce(jsonb_agg(jsonb_build_object('id', n.id, 'kind', n.kind,
      'decision_kind', n.decision_kind, 'text', n.text, 'at', n.at) ORDER BY n.at, n.id),
      '[]'::jsonb),
    'tainted', coalesce(bool_or(n.tainted), false) OR EXISTS (SELECT 1 FROM runtime.plan_task t
      WHERE t.plan_id = p.id AND t.user_id = p.user_id AND t.tainted))
  FROM (SELECT x.* FROM runtime.plan_note x WHERE x.plan_id = p.id AND x.user_id = p.user_id
        ORDER BY x.at DESC, x.id DESC LIMIT 20) n
$$;

-- View next: what to work on, what runs, what is blocked and what the plan waits for.
CREATE OR REPLACE FUNCTION runtime.plan_show_next(p runtime.plan) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public AS $$
  SELECT jsonb_build_object('plan', runtime.plan_summary(p.id),
    'next', to_jsonb(runtime.plan_next_ids(p)),
    'started', coalesce(jsonb_agg(t.id ORDER BY t.wave, t.position, t.id)
      FILTER (WHERE t.status = 'started'), '[]'::jsonb),
    'blocked', coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'block_reason', t.block_reason)
      ORDER BY t.wave, t.position, t.id) FILTER (WHERE t.status = 'blocked'), '[]'::jsonb),
    'needs', CASE WHEN p.status = 'needs_user' THEN 'answer'
      WHEN p.approval_required AND p.approved_at IS NULL THEN 'approval' END,
    'tainted', coalesce(bool_or(t.tainted), false))
  FROM runtime.plan_task t WHERE t.plan_id = p.id AND t.user_id = p.user_id
$$;

-- View brief: every stored field of the tasks in p_ids (at most 10, else 'plan_cap'), or of the
-- `next` tasks. A sub-agent reads only the task it was spawned for; a reviewer has none.
CREATE OR REPLACE FUNCTION runtime.plan_show_brief(
  p runtime.plan, a runtime.plan_caller, p_ids jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
DECLARE v_ids text[]; v_own jsonb := jsonb_build_array(a.sub_plan_task_id);
BEGIN
  IF a.sub_agent_id IS NOT NULL THEN
    IF a.review_id IS NOT NULL OR a.sub_plan_task_id IS NULL
       OR coalesce(p_ids, v_own) IS DISTINCT FROM v_own THEN
      RAISE EXCEPTION 'plan_task_not_yours';
    END IF;
    v_ids := ARRAY[a.sub_plan_task_id];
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

-- View findings: the review findings of the plan, oldest first.
CREATE OR REPLACE FUNCTION runtime.plan_show_findings(p runtime.plan) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public AS $$
  SELECT jsonb_build_object('findings', coalesce(jsonb_agg(to_jsonb(f) - 'user_id'
      ORDER BY f.created_at, f.id), '[]'::jsonb),
    'tainted', coalesce(bool_or(f.tainted), false))
  FROM runtime.plan_finding f WHERE f.plan_id = p.id AND f.user_id = p.user_id
$$;

-- View checks: the last 50 checks of the plan, oldest first.
CREATE OR REPLACE FUNCTION runtime.plan_show_checks(p runtime.plan) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public AS $$
  SELECT jsonb_build_object('checks', coalesce(jsonb_agg(to_jsonb(c) - 'user_id'
      ORDER BY c.at, c.id), '[]'::jsonb),
    'tainted', coalesce(bool_or(c.tainted), false))
  FROM (SELECT x.* FROM runtime.plan_check x WHERE x.plan_id = p.id AND x.user_id = p.user_id
        ORDER BY x.at DESC, x.id DESC LIMIT 50) c
$$;

-- 2. plan_record_checks -> {passed, done, attempts, escalate, plan}: the `verify` action. The
-- lead stores the checks it ran itself on the started tasks of one wave or of the whole plan.
CREATE OR REPLACE FUNCTION runtime.plan_record_checks(
  p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, p_tainted);
  v_plan runtime.plan;
  v_wave integer;
  v_ids text[];
BEGIN
  IF a.sub_agent_id IS NOT NULL THEN RAISE EXCEPTION 'plan_lead_only'; END IF;
  v_plan := runtime.plan_load(runtime.plan_arg_id(p_args), a, true);
  IF v_plan.status <> 'open' THEN RAISE EXCEPTION 'plan_not_open'; END IF;
  PERFORM runtime.plan_checks_args(p_args);
  IF p_args->>'scope' = 'wave' THEN v_wave := (p_args->>'wave')::integer; END IF;
  INSERT INTO runtime.plan_check (id, plan_id, user_id, scope, wave, commit_sha, command,
    exit_code, summary, source, tainted)
  SELECT runtime.plan_new_id(), v_plan.id, a.user_id, p_args->>'scope', v_wave,
    p_args->>'commit', e->>'command', (e->>'exit_code')::integer, coalesce(e->>'summary', ''),
    'self', a.tainted
  FROM jsonb_array_elements(p_args->'checks') e;
  SELECT coalesce(array_agg(t.id ORDER BY t.wave, t.position, t.id), '{}') INTO v_ids
  FROM runtime.plan_task t WHERE t.plan_id = v_plan.id AND t.user_id = a.user_id
    AND t.status = 'started' AND (v_wave IS NULL OR t.wave = v_wave);
  RETURN runtime.plan_checks_apply(v_plan, v_ids,
    NOT jsonb_path_exists(p_args->'checks', '$[*].exit_code ? (@ != 0)'));
END $$;

-- plan_ship -> {plan, mode}. Without a result the lead asks whether the plan may ship and gets
-- the mode; with one it reports what it shipped. No gate here: `shipped` is what the lead said.
CREATE OR REPLACE FUNCTION runtime.plan_ship(p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, p_tainted);
  v_plan runtime.plan;
  v_mode text;
BEGIN
  IF a.sub_agent_id IS NOT NULL THEN RAISE EXCEPTION 'plan_lead_only'; END IF;
  v_plan := runtime.plan_load(runtime.plan_arg_id(p_args), a, true);
  IF p_args ? 'result' THEN
    PERFORM runtime.plan_ship_result(v_plan, p_args->'result', a.tainted);
    v_mode := v_plan.ship_mode;
  ELSE
    PERFORM runtime.plan_ship_gates(v_plan);
    v_mode := CASE WHEN v_plan.repo_key LIKE 'local:%' THEN 'local'
      WHEN p_args->'has_pr_tool' = 'true'::jsonb THEN 'pr' ELSE 'push-only' END;
    UPDATE runtime.plan SET status = 'ready_to_ship', ship_mode = v_mode,
      tainted = tainted OR a.tainted, updated_at = now()
    WHERE id = v_plan.id AND user_id = a.user_id;
  END IF;
  RETURN jsonb_build_object('plan', runtime.plan_summary(v_plan.id), 'mode', v_mode);
END $$;

-- plan_map -> {map, updated_at, tainted} for read, {updated_at} for write: the map of the agent
-- for a repository. A lead names a plan or, through the worker, a repo key; a sub-agent only
-- reads, and only for its own plan; a reviewer reaches no map.
CREATE OR REPLACE FUNCTION runtime.plan_map(p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, p_tainted);
  v_plan runtime.plan;
  v_op text := p_args->>'op';
BEGIN
  IF p_args ?& ARRAY['plan', 'repo_key'] THEN RAISE EXCEPTION 'plan_invalid'; END IF;
  IF a.review_id IS NOT NULL THEN RAISE EXCEPTION 'plan_lead_only'; END IF;
  v_plan := runtime.plan_named(a, p_args);
  IF coalesce(v_op NOT IN ('read', 'write'), true)
     OR (v_plan.id IS NULL AND NOT runtime.plan_text_ok(p_args->'repo_key', 600)) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  IF v_op = 'read' THEN
    RETURN runtime.plan_map_read(a, coalesce(v_plan.repo_key, p_args->>'repo_key'));
  END IF;
  IF a.sub_agent_id IS NOT NULL THEN RAISE EXCEPTION 'plan_map_read_only'; END IF;
  RETURN runtime.plan_map_write(a, coalesce(v_plan.repo_key, p_args->>'repo_key'), p_args->'map');
END $$;

-- plan_show -> {view, ..., tainted}. VOLATILE: plan_load records the link of the reading task.
-- A lead that names nothing gets the list, and with a repo key the plan of that key that is not
-- shipped or abandoned. A sub-agent reads the summary and the brief of its own task, no more.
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
  IF a.sub_agent_id IS NOT NULL AND v_view NOT IN ('summary', 'brief') THEN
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
      AND p.proname IN ('plan_check_ok', 'plan_checks_args', 'plan_checks_apply', 'plan_ship_gates',
        'plan_ship_result', 'plan_named', 'plan_map_read', 'plan_map_write', 'plan_next_ids',
        'plan_show_list', 'plan_show_summary', 'plan_show_next', 'plan_show_brief',
        'plan_show_findings', 'plan_show_checks', 'plan_record_checks', 'plan_ship', 'plan_map',
        'plan_show')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO runtime_owner', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION runtime.plan_record_checks(public.ulid, jsonb, boolean) TO agent_worker_plan;
GRANT EXECUTE ON FUNCTION runtime.plan_ship(public.ulid, jsonb, boolean) TO agent_worker_plan;
GRANT EXECUTE ON FUNCTION runtime.plan_map(public.ulid, jsonb, boolean) TO agent_worker_plan;
GRANT EXECUTE ON FUNCTION runtime.plan_show(public.ulid, jsonb) TO agent_worker_plan;
