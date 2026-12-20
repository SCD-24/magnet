CREATE OR REPLACE FUNCTION runtime.plan_path_norm(p text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public AS $$
  SELECT substr(regexp_replace(regexp_replace('/' || p, '/+', '/', 'g'), '/\.(?=/|$)', '', 'g'), 2)
$$;
CREATE OR REPLACE FUNCTION runtime.plan_paths_overlap(a jsonb, b jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime, public AS $$
  SELECT EXISTS (
    SELECT 1
    FROM (SELECT runtime.plan_path_norm(x) AS n FROM jsonb_array_elements_text(a) x) l,
      (SELECT runtime.plan_path_norm(y) AS n FROM jsonb_array_elements_text(b) y) r
    WHERE l.n = '' OR r.n = '' OR l.n ~ '(^|/)\.\.(/|$)' OR r.n ~ '(^|/)\.\.(/|$)'
      OR l.n = r.n OR (right(l.n, 1) = '/' AND starts_with(r.n, l.n))
      OR (right(r.n, 1) = '/' AND starts_with(l.n, r.n)))
$$;

CREATE OR REPLACE FUNCTION runtime.plan_wave_overlap(p_plan_id public.ulid, p_user public.ulid)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public AS $$
  WITH p AS (
    SELECT t.id, t.wave, runtime.plan_path_norm(f) AS n
    FROM runtime.plan_task t, jsonb_array_elements_text(t.files || t.shared_files) f
    WHERE t.plan_id = p_plan_id AND t.user_id = p_user AND t.status <> 'done'),
  q AS (SELECT p.id, p.wave, p.n, p.n = '' OR p.n ~ '(^|/)\.\.(/|$)' AS wild FROM p)
  SELECT EXISTS (SELECT 1 FROM q x JOIN q y ON y.wave = x.wave AND y.n = x.n AND y.id <> x.id)
    OR EXISTS (SELECT 1 FROM q x JOIN q y ON y.wave = x.wave AND y.id <> x.id
               WHERE x.wild OR (right(x.n, 1) = '/' AND starts_with(y.n, x.n)))
$$;

CREATE OR REPLACE FUNCTION runtime.plan_put_tasks(
  p_plan_id public.ulid, p_user public.ulid, p_tasks jsonb, p_tainted boolean)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
DECLARE v_count integer; v_next integer;
BEGIN
  IF p_tasks IS NOT NULL THEN
    IF jsonb_typeof(p_tasks) <> 'array' THEN RAISE EXCEPTION 'plan_invalid'; END IF;
    SELECT count(*), coalesce(max(t.position), -1) + 1 INTO v_count, v_next
    FROM runtime.plan_task t WHERE t.plan_id = p_plan_id AND t.user_id = p_user;
    IF v_count + jsonb_array_length(p_tasks) > 40 THEN RAISE EXCEPTION 'plan_cap'; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_tasks) e
               WHERE NOT runtime.plan_task_valid(e, true))
       OR (SELECT count(*) <> count(DISTINCT e->>'id') FROM jsonb_array_elements(p_tasks) e)
       OR EXISTS (SELECT 1 FROM runtime.plan_task t, jsonb_array_elements(p_tasks) e
                  WHERE t.plan_id = p_plan_id AND t.user_id = p_user AND t.id = e->>'id') THEN
      RAISE EXCEPTION 'plan_invalid';
    END IF;
    INSERT INTO runtime.plan_task (plan_id, id, user_id, wave, position, title, brief, files,
      shared_files, complexity, done_when, tainted)
    SELECT p_plan_id, e->>'id', p_user, (e->>'wave')::integer, v_next + o, e->>'title',
      e->>'brief', e->'files', coalesce(e->'shared_files', '[]'::jsonb), e->>'complexity',
      e->>'done_when', coalesce(p_tainted, false)
    FROM jsonb_array_elements(p_tasks) WITH ORDINALITY AS x(e, o);
  END IF;
  IF runtime.plan_wave_overlap(p_plan_id, p_user) THEN
    RAISE EXCEPTION 'plan_files_overlap';
  END IF;
END $$;
CREATE OR REPLACE FUNCTION runtime.plan_update_tasks(
  p_plan runtime.plan, p_args jsonb, p_tainted boolean)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
DECLARE v_change jsonb := p_args->'change_tasks'; v_ids text[];
BEGIN
  IF NOT p_args ?| '{remove_tasks,change_tasks,add_tasks,reopen_tasks}' THEN RETURN; END IF;
  v_ids := runtime.plan_task_ids(p_plan, p_args->'remove_tasks', '{open}');
  DELETE FROM runtime.plan_task t
  WHERE t.plan_id = p_plan.id AND t.user_id = p_plan.user_id AND t.id = ANY (v_ids);
  IF jsonb_typeof(v_change) <> 'array' THEN RAISE EXCEPTION 'plan_invalid'; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_change) e
             WHERE NOT runtime.plan_task_valid(e, false)) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  PERFORM runtime.plan_task_ids(p_plan, (SELECT jsonb_agg(e->'id')
    FROM jsonb_array_elements(v_change) e), '{open,blocked}');
  UPDATE runtime.plan_task t SET wave = coalesce((e->>'wave')::integer, t.wave),
    title = coalesce(e->>'title', t.title), brief = coalesce(e->>'brief', t.brief),
    files = coalesce(e->'files', t.files), shared_files = coalesce(e->'shared_files', t.shared_files),
    complexity = coalesce(e->>'complexity', t.complexity),
    done_when = coalesce(e->>'done_when', t.done_when),
    tainted = t.tainted OR coalesce(p_tainted, false), updated_at = now()
  FROM jsonb_array_elements(v_change) e
  WHERE t.plan_id = p_plan.id AND t.user_id = p_plan.user_id AND t.id = e->>'id';
  PERFORM runtime.plan_put_tasks(p_plan.id, p_plan.user_id, p_args->'add_tasks', p_tainted);
  v_ids := runtime.plan_task_ids(p_plan, p_args->'reopen_tasks', '{done,blocked}');
  UPDATE runtime.plan_task t SET status = 'open', block_reason = NULL, updated_at = now()
  WHERE t.plan_id = p_plan.id AND t.user_id = p_plan.user_id AND t.id = ANY (v_ids);
  IF runtime.plan_wave_overlap(p_plan.id, p_plan.user_id) THEN
    RAISE EXCEPTION 'plan_files_overlap';
  END IF;
  UPDATE runtime.plan SET approved_at = CASE WHEN approval_required THEN NULL ELSE approved_at END,
    status = CASE WHEN status = 'ready_to_ship' THEN 'open' ELSE status END
  WHERE id = p_plan.id AND user_id = p_plan.user_id;
END $$;

CREATE OR REPLACE FUNCTION runtime.plan_task_unmerged(
  p_plan_id public.ulid, p_user public.ulid, p_task text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public AS $$
  SELECT coalesce((
    SELECT s.workspace_state IN ('pending', 'ready', 'kept', 'conflict', 'uncommitted')
      AND NOT EXISTS (SELECT 1 FROM runtime.plan_attempt a
        WHERE a.plan_id = p_plan_id AND a.task_id = p_task AND a.user_id = p_user
          AND a.cause = 'blocked' AND a.at > s.created_at)
    FROM runtime.sub_agent s
    WHERE s.plan_id = p_plan_id AND s.plan_task_id = p_task AND s.user_id = p_user
      AND s.review_id IS NULL AND s.isolation = 'workspace' AND s.workspace_repo IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM runtime.sub_agent h
        WHERE h.id = s.parent_sub_agent_id AND h.user_id = p_user
          AND h.plan_id = s.plan_id AND h.plan_task_id = s.plan_task_id)
    ORDER BY s.created_at DESC, s.id DESC LIMIT 1), false)
$$;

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
  SELECT coalesce(array_agg(t.id ORDER BY t.wave, t.position, t.id), '{}') INTO v_ids
  FROM runtime.plan_task t WHERE t.plan_id = v_plan.id AND t.user_id = a.user_id
    AND t.status = 'started' AND (v_wave IS NULL OR t.wave = v_wave);
  IF EXISTS (SELECT 1 FROM unnest(v_ids) x
             WHERE runtime.plan_task_unmerged(v_plan.id, a.user_id, x)) THEN
    RAISE EXCEPTION 'plan_branch_unmerged';
  END IF;
  INSERT INTO runtime.plan_check (id, plan_id, user_id, scope, wave, commit_sha, command,
    exit_code, summary, source, tainted)
  SELECT runtime.plan_new_id(), v_plan.id, a.user_id, p_args->>'scope', v_wave,
    p_args->>'commit', e->>'command', (e->>'exit_code')::integer, coalesce(e->>'summary', ''),
    'self', a.tainted
  FROM jsonb_array_elements(p_args->'checks') e;
  RETURN runtime.plan_checks_apply(v_plan, v_ids,
    NOT jsonb_path_exists(p_args->'checks', '$[*].exit_code ? (@ != 0)'));
END $$;

CREATE OR REPLACE FUNCTION runtime.plan_left(p_task_id public.ulid, p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, false);
  v_plan runtime.plan;
BEGIN
  IF a.sub_agent_id IS NOT NULL THEN RAISE EXCEPTION 'plan_lead_only'; END IF;
  v_plan := runtime.plan_load(runtime.plan_arg_id(p_args), a, false);
  RETURN jsonb_build_object('left', coalesce((
    SELECT jsonb_agg(jsonb_build_object('task', s.plan_task_id,
        'branch', CASE WHEN s.workspace_state = 'failed' THEN 'sub/' || lower(s.id)
          ELSE s.workspace_branch END,
        'path', CASE WHEN s.workspace_state = 'failed' THEN '~/.sub-agents/' || lower(s.id)
          ELSE s.workspace_path END,
        'state', s.workspace_state) ORDER BY s.created_at, s.id)
    FROM (SELECT x.* FROM runtime.sub_agent x
          WHERE x.plan_id = v_plan.id AND x.user_id = a.user_id
            AND (x.workspace_state IN ('ready', 'kept', 'conflict', 'uncommitted')
              OR (x.workspace_state = 'failed' AND x.workspace_repo IS NOT NULL))
          ORDER BY x.created_at, x.id LIMIT 40) s), '[]'::jsonb));
END $$;

DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'runtime'::regnamespace
      AND p.proname IN ('plan_path_norm', 'plan_paths_overlap', 'plan_wave_overlap',
        'plan_put_tasks', 'plan_update_tasks', 'plan_task_unmerged', 'plan_record_checks',
        'plan_left')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO runtime_owner', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION runtime.plan_path_norm(text) TO runtime_service;
GRANT EXECUTE ON FUNCTION runtime.plan_paths_overlap(jsonb, jsonb) TO runtime_service;
GRANT EXECUTE ON FUNCTION runtime.plan_record_checks(public.ulid, jsonb, boolean) TO agent_worker_plan;
GRANT EXECUTE ON FUNCTION runtime.plan_left(public.ulid, jsonb) TO agent_worker_plan;
