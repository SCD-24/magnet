-- Owning component: operational-store (plan helpers and the plan functions create and update;
-- additive, idempotent).
-- The worker has no table access to the plan store (0177): it changes a plan only through the
-- SECURITY DEFINER functions here and in 0180 and 0181, after SET LOCAL ROLE agent_worker_plan.
-- 1. Type runtime.plan_caller: who calls, as runtime.plan_actor derives it. The caller is never
--    trusted for who it is: the user is app.user_id, the agent owns the task, the sub-agent is the
--    runtime.sub_agent row of the task, and `tainted` is p_tainted OR the task carries inherited
--    taint. Every plan function calls plan_actor first and never reads p_tainted itself.
-- 2. Helpers: plain functions owned by runtime_owner, EXECUTE granted to nobody.
-- 3. runtime.plan_create and runtime.plan_update, EXECUTE only for agent_worker_plan.
-- A refusal is RAISE EXCEPTION (SQLSTATE P0001) whose message is exactly one plan error code.
-- FORCE ROW LEVEL SECURITY binds runtime_owner too; every statement also filters on user_id.
-- Lock order: the key's advisory lock, the agent's limit lock, the plan row FOR UPDATE, child rows.

DO $$
BEGIN
  IF to_regtype('runtime.plan_caller') IS NULL THEN
    CREATE TYPE runtime.plan_caller AS (user_id public.ulid, agent_id public.ulid,
      task_id public.ulid, sub_agent_id public.ulid, sub_plan_id public.ulid,
      sub_plan_task_id text, review_id public.ulid, tainted boolean);
    ALTER TYPE runtime.plan_caller OWNER TO runtime_owner;
  END IF;
END $$;
-- 2. Helpers. A fresh ULID: 10 characters of millisecond time, then 16 of randomness (as 0127).
CREATE OR REPLACE FUNCTION runtime.plan_new_id() RETURNS public.ulid
LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  crockford constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  v_ms bigint := floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;
  -- Bytes 0-5 of a v4 uuid are fully random; two uuids give the 80 random bits of a ULID.
  v_rand bytea := substring(uuid_send(gen_random_uuid()) FROM 1 FOR 5)
    || substring(uuid_send(gen_random_uuid()) FROM 1 FOR 5);
  v_half bigint;
  v_id text := '';
BEGIN
  FOR i IN 1..10 LOOP
    v_id := substr(crockford, (v_ms % 32)::int + 1, 1) || v_id;
    v_ms := v_ms / 32;
  END LOOP;
  FOR h IN 0..1 LOOP
    v_half := 0;
    FOR i IN 0..4 LOOP v_half := v_half * 256 + get_byte(v_rand, h * 5 + i); END LOOP;
    FOR i IN REVERSE 7..0 LOOP
      v_id := v_id || substr(crockford, ((v_half >> (i * 5)) & 31)::int + 1, 1);
    END LOOP;
  END LOOP;
  RETURN v_id;
END $$;
-- A JSON string of 1..p_max characters. Never NULL.
CREATE OR REPLACE FUNCTION runtime.plan_text_ok(p jsonb, p_max integer) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(jsonb_typeof(p) = 'string' AND char_length(p #>> '{}') BETWEEN 1 AND p_max, false)
$$;
-- At most 100 file paths of 1..300 characters.
CREATE OR REPLACE FUNCTION runtime.plan_paths_ok(p jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime AS $$
  SELECT CASE WHEN jsonb_typeof(p) = 'array' AND jsonb_array_length(p) <= 100 THEN
    NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p) e WHERE NOT runtime.plan_text_ok(e, 300))
  ELSE false END
$$;
-- An object of boolean risk flags; no other key.
CREATE OR REPLACE FUNCTION runtime.plan_risk_ok(p jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN jsonb_typeof(p) = 'object' THEN
    NOT EXISTS (SELECT 1 FROM jsonb_each(p) e WHERE jsonb_typeof(e.value) <> 'boolean' OR e.key
      NOT IN ('deletes_data', 'changes_public_contract', 'changes_stored_format'))
  ELSE false END
$$;
-- One task object: a valid id, every given field valid, no other key. p_full also requires the
-- fields a new task needs; without it the object is a change to a task.
CREATE OR REPLACE FUNCTION runtime.plan_task_valid(p jsonb, p_full boolean) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime AS $$
  SELECT CASE WHEN jsonb_typeof(p) = 'object' AND jsonb_typeof(p->'id') = 'string' THEN
    (p->>'id') ~ '^[a-z0-9][a-z0-9-]{0,31}$'
    AND (NOT p_full OR p ?& ARRAY['wave', 'title', 'brief', 'files', 'complexity', 'done_when'])
    AND (SELECT bool_and(CASE e.key
        WHEN 'id' THEN true
        WHEN 'wave' THEN jsonb_typeof(e.value) = 'number' AND e.value::text ~ '^[1-8]$'
        WHEN 'title' THEN runtime.plan_text_ok(e.value, 200)
        WHEN 'brief' THEN runtime.plan_text_ok(e.value, 8000)
        WHEN 'done_when' THEN runtime.plan_text_ok(e.value, 4000)
        WHEN 'files' THEN runtime.plan_paths_ok(e.value)
        WHEN 'shared_files' THEN runtime.plan_paths_ok(e.value)
        WHEN 'complexity' THEN e.value IN ('"low"', '"medium"', '"high"')
        ELSE false END) FROM jsonb_each(p) e)
  ELSE false END
$$;
-- The plan fields of create and update: every key of p_required is there and every given field
-- is valid. Keys this does not know (ids, task lists, the tool's own repo input) pass.
CREATE OR REPLACE FUNCTION runtime.plan_fields_ok(p jsonb, p_required text[]) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime AS $$
  SELECT CASE WHEN jsonb_typeof(p) = 'object' AND p ?& p_required THEN
    (SELECT coalesce(bool_and(CASE
        WHEN e.key IN ('request', 'goal', 'out_of_scope', 'assumptions', 'impact')
          THEN runtime.plan_text_ok(e.value, 4000)
        WHEN e.key IN ('base_ref', 'branch', 'repo_label') THEN runtime.plan_text_ok(e.value, 200)
        WHEN e.key = 'repo_key' THEN runtime.plan_text_ok(e.value, 600)
        WHEN e.key = 'base_sha'
          THEN jsonb_typeof(e.value) = 'string' AND (e.value #>> '{}') ~ '^[0-9a-f]{40}$'
        WHEN e.key = 'risk' THEN runtime.plan_risk_ok(e.value)
        ELSE true END), true) FROM jsonb_each(p) e)
  ELSE false END
$$;
-- Who calls: 'plan_task_unknown' unless p_task_id is a user task with an agent and <= 1 sub-agent.
CREATE OR REPLACE FUNCTION runtime.plan_actor(p_task_id public.ulid, p_tainted boolean)
RETURNS runtime.plan_caller LANGUAGE plpgsql STABLE SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_agent public.ulid;
  v_taint text[];
  a runtime.plan_caller;
BEGIN
  IF coalesce(v_user, '') <> '' THEN
    SELECT t.owner_agent_id, t.inherited_taint INTO v_agent, v_taint
    FROM runtime.task t WHERE t.id = p_task_id AND t.user_id = v_user;
  END IF;
  IF v_agent IS NULL OR (SELECT count(*) FROM runtime.sub_agent s WHERE s.child_task_id = p_task_id
    AND s.user_id = v_user) > 1 THEN RAISE EXCEPTION 'plan_task_unknown'; END IF;
  SELECT s.id, s.plan_id, s.plan_task_id, s.review_id
    INTO a.sub_agent_id, a.sub_plan_id, a.sub_plan_task_id, a.review_id
  FROM runtime.sub_agent s WHERE s.child_task_id = p_task_id AND s.user_id = v_user;
  a.user_id := v_user; a.agent_id := v_agent; a.task_id := p_task_id;
  a.tainted := coalesce(p_tainted, false) OR coalesce(cardinality(v_taint), 0) > 0;
  RETURN a;
END $$;
-- The plan of the caller's user and agent, locked when p_lock, else 'plan_not_found'. A sub-agent
-- reaches only the plan it was spawned for. Links the calling task to the plan once.
CREATE OR REPLACE FUNCTION runtime.plan_load(
  p_plan_id public.ulid, a runtime.plan_caller, p_lock boolean)
RETURNS runtime.plan LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
DECLARE v_plan runtime.plan;
BEGIN
  IF p_lock THEN
    PERFORM 1 FROM runtime.plan p
    WHERE p.id = p_plan_id AND p.user_id = a.user_id AND p.agent_id = a.agent_id FOR UPDATE;
  END IF;
  SELECT p.* INTO v_plan FROM runtime.plan p
  WHERE p.id = p_plan_id AND p.user_id = a.user_id AND p.agent_id = a.agent_id;
  IF v_plan.id IS NULL THEN RAISE EXCEPTION 'plan_not_found'; END IF;
  IF a.sub_agent_id IS NOT NULL THEN
    IF a.sub_plan_id IS NULL THEN RAISE EXCEPTION 'plan_not_linked'; END IF;
    IF a.sub_plan_id <> v_plan.id THEN RAISE EXCEPTION 'plan_not_yours'; END IF;
  END IF;
  INSERT INTO runtime.plan_link (plan_id, task_id, user_id, role)
  VALUES (v_plan.id, a.task_id, a.user_id, CASE WHEN a.review_id IS NOT NULL THEN 'reviewer'
    WHEN a.sub_agent_id IS NOT NULL THEN 'sub' ELSE 'continuation' END)
  ON CONFLICT DO NOTHING;
  RETURN v_plan;
END $$;
-- 'plan_limit' when one more open plan (p_map_key NULL) or a repo map under a new key would pass
-- the agent's cap. Takes the agent's limit lock, so the writers of one agent count in turn.
CREATE OR REPLACE FUNCTION runtime.plan_limit(a runtime.plan_caller, p_map_key text) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
DECLARE -- PLAN_MAX_OPEN_PLANS and PLAN_MAX_REPO_MAPS of the plan contract.
  max_open_plans constant integer := 20; max_repo_maps constant integer := 50;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('plans:' || a.user_id || ':' || a.agent_id, 0));
  IF (CASE WHEN p_map_key IS NULL THEN (SELECT count(*) >= max_open_plans FROM runtime.plan p
      WHERE p.user_id = a.user_id AND p.agent_id = a.agent_id
        AND p.status NOT IN ('shipped', 'abandoned'))
    ELSE (SELECT count(*) >= max_repo_maps AND NOT coalesce(bool_or(m.repo_key = p_map_key), false)
      FROM runtime.repo_map m WHERE m.user_id = a.user_id AND m.agent_id = a.agent_id)
    END) THEN RAISE EXCEPTION 'plan_limit'; END IF;
END $$;
-- The `plan` summary of a result; tasks by wave, then position. `tainted`: the plan's or any task's.
CREATE OR REPLACE FUNCTION runtime.plan_summary(p_plan_id public.ulid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, runtime, public AS $$
  SELECT jsonb_build_object('id', p.id, 'status', p.status, 'status_reason', p.status_reason,
    'question', p.question, 'repo_key', p.repo_key, 'repo_label', p.repo_label,
    'approval_required', p.approval_required, 'approved', p.approved_at IS NOT NULL,
    'base_ref', p.base_ref, 'base_sha', p.base_sha, 'branch', p.branch,
    'tainted', p.tainted OR EXISTS (SELECT 1 FROM runtime.plan_task x
      WHERE x.plan_id = p.id AND x.user_id = p.user_id AND x.tainted),
    'tasks', coalesce((SELECT jsonb_agg(jsonb_build_object('id', t.id, 'wave', t.wave,
        'title', t.title, 'status', t.status, 'attempts', (SELECT count(*)
          FROM runtime.plan_attempt a WHERE a.plan_id = t.plan_id AND a.task_id = t.id
            AND a.user_id = t.user_id AND a.cause = 'verify_failed'))
        ORDER BY t.wave, t.position, t.id)
      FROM runtime.plan_task t WHERE t.plan_id = p.id AND t.user_id = p.user_id), '[]'::jsonb))
  FROM runtime.plan p
  WHERE p.id = p_plan_id AND p.user_id = current_setting('app.user_id', true)
$$;
-- Inserts new tasks (TASK_ITEM objects) with the given taint, after the tasks the plan holds.
CREATE OR REPLACE FUNCTION runtime.plan_put_tasks(
  p_plan_id public.ulid, p_user public.ulid, p_tasks jsonb, p_tainted boolean)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
DECLARE v_count integer; v_next integer;
BEGIN
  IF p_tasks IS NULL THEN RETURN; END IF;
  IF jsonb_typeof(p_tasks) <> 'array' THEN RAISE EXCEPTION 'plan_invalid'; END IF;
  SELECT count(*), coalesce(max(t.position), -1) + 1 INTO v_count, v_next
  FROM runtime.plan_task t WHERE t.plan_id = p_plan_id AND t.user_id = p_user;
  IF v_count + jsonb_array_length(p_tasks) > 40 THEN RAISE EXCEPTION 'plan_cap'; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_tasks) e WHERE NOT runtime.plan_task_valid(e, true))
     OR (SELECT count(*) <> count(DISTINCT e->>'id') FROM jsonb_array_elements(p_tasks) e)
     OR EXISTS (SELECT 1 FROM runtime.plan_task t, jsonb_array_elements(p_tasks) e
                WHERE t.plan_id = p_plan_id AND t.user_id = p_user AND t.id = e->>'id') THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  INSERT INTO runtime.plan_task (plan_id, id, user_id, wave, position, title, brief, files,
    shared_files, complexity, done_when, tainted)
  SELECT p_plan_id, e->>'id', p_user, (e->>'wave')::integer, v_next + o, e->>'title', e->>'brief',
    e->'files', coalesce(e->'shared_files', '[]'::jsonb), e->>'complexity', e->>'done_when',
    coalesce(p_tainted, false)
  FROM jsonb_array_elements(p_tasks) WITH ORDINALITY AS x(e, o);
END $$;
-- The distinct task ids of a JSON array of ids. 'plan_invalid' for a bad shape, a repeated id or
-- an id the plan does not hold; 'plan_task_state' when a task's status is not in p_allowed.
CREATE OR REPLACE FUNCTION runtime.plan_task_ids(p_plan runtime.plan, p_ids jsonb, p_allowed text[])
RETURNS text[] LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
DECLARE v_ids text[]; v_found integer; v_ok integer;
BEGIN
  IF p_ids IS NULL THEN RETURN '{}'; END IF;
  IF jsonb_typeof(p_ids) <> 'array' OR jsonb_path_exists(p_ids, '$[*] ? (@.type() != "string")')
  THEN RAISE EXCEPTION 'plan_invalid'; END IF;
  SELECT coalesce(array_agg(DISTINCT x), '{}') INTO v_ids FROM jsonb_array_elements_text(p_ids) x;
  SELECT count(*), count(*) FILTER (WHERE t.status = ANY (p_allowed)) INTO v_found, v_ok
  FROM runtime.plan_task t
  WHERE t.plan_id = p_plan.id AND t.user_id = p_plan.user_id AND t.id = ANY (v_ids);
  IF cardinality(v_ids) <> jsonb_array_length(p_ids) OR v_found <> cardinality(v_ids) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  IF v_ok <> v_found THEN RAISE EXCEPTION 'plan_task_state'; END IF;
  RETURN v_ids;
END $$;
-- plan_update, part 1: the text fields given are replaced; the plan now holds the caller's text.
CREATE OR REPLACE FUNCTION runtime.plan_update_fields(
  p_plan runtime.plan, p_args jsonb, p_tainted boolean)
RETURNS void LANGUAGE sql SET search_path = pg_catalog, runtime, public AS $$
  UPDATE runtime.plan SET goal = coalesce(p_args->>'goal', goal),
    out_of_scope = coalesce(p_args->>'out_of_scope', out_of_scope),
    assumptions = coalesce(p_args->>'assumptions', assumptions),
    impact = coalesce(p_args->>'impact', impact), branch = coalesce(p_args->>'branch', branch),
    tainted = tainted OR coalesce(p_tainted, false), updated_at = now()
  WHERE id = p_plan.id AND user_id = p_plan.user_id
$$;
-- Part 2: the base moves only while every task is open and no attempt is recorded.
CREATE OR REPLACE FUNCTION runtime.plan_update_base(p_plan runtime.plan, p_args jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
BEGIN
  IF NOT p_args ?| ARRAY['base_ref', 'base_sha'] THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM runtime.plan_task t WHERE t.plan_id = p_plan.id
               AND t.user_id = p_plan.user_id AND t.status <> 'open')
     OR EXISTS (SELECT 1 FROM runtime.plan_attempt a
                WHERE a.plan_id = p_plan.id AND a.user_id = p_plan.user_id) THEN
    RAISE EXCEPTION 'plan_base_locked';
  END IF;
  UPDATE runtime.plan SET base_ref = coalesce(p_args->>'base_ref', base_ref),
    base_sha = coalesce(p_args->>'base_sha', base_sha)
  WHERE id = p_plan.id AND user_id = p_plan.user_id;
END $$;
-- Part 3: `remote` re-keys a plan filed under a local key; the agent's map follows when the new
-- key has none. The caller holds the advisory lock of the new key.
CREATE OR REPLACE FUNCTION runtime.plan_update_remote(p_plan runtime.plan, p_args jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
DECLARE v_key text := p_args->>'repo_key';
BEGIN
  IF NOT p_args ? 'remote' THEN RETURN; END IF;
  IF p_plan.repo_key NOT LIKE 'local:%' THEN RAISE EXCEPTION 'plan_invalid'; END IF;
  IF EXISTS (SELECT 1 FROM runtime.plan p WHERE p.user_id = p_plan.user_id
               AND p.agent_id = p_plan.agent_id AND p.repo_key = v_key AND p.id <> p_plan.id
               AND p.status NOT IN ('shipped', 'abandoned')) THEN
    RAISE EXCEPTION 'plan_open_exists';
  END IF;
  UPDATE runtime.plan SET repo_key = v_key, repo_label = p_args->>'repo_label'
  WHERE id = p_plan.id AND user_id = p_plan.user_id;
  UPDATE runtime.repo_map m SET repo_key = v_key
  WHERE m.user_id = p_plan.user_id AND m.agent_id = p_plan.agent_id
    AND m.repo_key = p_plan.repo_key
    AND NOT EXISTS (SELECT 1 FROM runtime.repo_map n WHERE n.user_id = m.user_id
                      AND n.agent_id = m.agent_id AND n.repo_key = v_key);
END $$;
-- Part 4: risk flags are only added. A flag given as true needs the user's approval again; no
-- plan function sets approval_required back to false or sets approved_at.
CREATE OR REPLACE FUNCTION runtime.plan_update_risk(p_plan runtime.plan, p_risk jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
DECLARE v_add jsonb;
BEGIN
  IF p_risk IS NULL THEN RETURN; END IF;
  IF p_plan.approval_required AND EXISTS (SELECT 1 FROM jsonb_each(p_risk) e
      WHERE e.value = 'false'::jsonb AND p_plan.risk->e.key = 'true'::jsonb) THEN
    RAISE EXCEPTION 'plan_needs_approval';
  END IF;
  SELECT jsonb_object_agg(e.key, e.value) INTO v_add
  FROM jsonb_each(p_risk) e WHERE e.value = 'true'::jsonb;
  IF v_add IS NULL THEN RETURN; END IF;
  UPDATE runtime.plan SET risk = risk || v_add, approval_required = true, approved_at = NULL
  WHERE id = p_plan.id AND user_id = p_plan.user_id;
END $$;
-- Part 5: remove (open tasks), change (open or blocked), add, reopen (done or blocked). Any task
-- change needs the approval again and returns a ready_to_ship plan to open.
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
  UPDATE runtime.plan SET approved_at = CASE WHEN approval_required THEN NULL ELSE approved_at END,
    status = CASE WHEN status = 'ready_to_ship' THEN 'open' ELSE status END
  WHERE id = p_plan.id AND user_id = p_plan.user_id;
END $$;
-- 3. plan_create -> {plan, created}. One plan per user, agent and repo key that is not shipped or
-- abandoned: a second create only links the task to it. 'plan_limit' over the cap of open plans.
CREATE OR REPLACE FUNCTION runtime.plan_create(p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, p_tainted);
  v_key text := p_args->>'repo_key';
  v_risk jsonb := coalesce(p_args->'risk', '{}'::jsonb);
  v_id public.ulid;
BEGIN
  IF a.sub_agent_id IS NOT NULL THEN RAISE EXCEPTION 'plan_lead_only'; END IF;
  IF NOT runtime.plan_fields_ok(p_args, ARRAY['repo_key', 'repo_label', 'request', 'goal']) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended('plan:' || a.user_id || ':' || a.agent_id || ':' || v_key, 0));
  SELECT p.id INTO v_id FROM runtime.plan p WHERE p.user_id = a.user_id
    AND p.agent_id = a.agent_id AND p.repo_key = v_key AND p.status NOT IN ('shipped', 'abandoned');
  IF v_id IS NOT NULL THEN
    PERFORM runtime.plan_load(v_id, a, false);
    RETURN jsonb_build_object('plan', runtime.plan_summary(v_id), 'created', false);
  END IF;
  PERFORM runtime.plan_limit(a, NULL);
  v_id := runtime.plan_new_id();
  INSERT INTO runtime.plan (id, user_id, agent_id, repo_key, repo_label, request, goal,
    out_of_scope, assumptions, impact, base_ref, base_sha, branch, risk, approval_required, tainted)
  VALUES (v_id, a.user_id, a.agent_id, v_key, p_args->>'repo_label', p_args->>'request',
    p_args->>'goal', coalesce(p_args->>'out_of_scope', ''), coalesce(p_args->>'assumptions', ''),
    coalesce(p_args->>'impact', ''), p_args->>'base_ref', p_args->>'base_sha', p_args->>'branch',
    v_risk, jsonb_path_exists(v_risk, '$.* ? (@ == true)'), a.tainted);
  PERFORM runtime.plan_put_tasks(v_id, a.user_id, p_args->'tasks', a.tainted);
  INSERT INTO runtime.plan_link (plan_id, task_id, user_id, role)
  VALUES (v_id, a.task_id, a.user_id, 'lead');
  RETURN jsonb_build_object('plan', runtime.plan_summary(v_id), 'created', true);
END $$;
-- plan_update -> {plan}. The lead changes an open or ready_to_ship plan.
CREATE OR REPLACE FUNCTION runtime.plan_update(p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, p_tainted);
  v_plan runtime.plan;
BEGIN
  IF a.sub_agent_id IS NOT NULL THEN RAISE EXCEPTION 'plan_lead_only'; END IF;
  IF NOT coalesce(p_args->>'plan' ~ '^[0-7][0-9A-HJKMNP-TV-Z]{25}$', false)
     OR NOT runtime.plan_fields_ok(p_args, CASE WHEN p_args ? 'remote'
       THEN ARRAY['repo_key', 'repo_label'] ELSE '{}'::text[] END) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  IF p_args ? 'remote' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(
      'plan:' || a.user_id || ':' || a.agent_id || ':' || (p_args->>'repo_key'), 0));
  END IF;
  v_plan := runtime.plan_load((p_args->>'plan')::public.ulid, a, true);
  IF v_plan.status NOT IN ('open', 'ready_to_ship') THEN RAISE EXCEPTION 'plan_not_open'; END IF;
  PERFORM runtime.plan_update_fields(v_plan, p_args, a.tainted);
  PERFORM runtime.plan_update_base(v_plan, p_args);
  PERFORM runtime.plan_update_remote(v_plan, p_args);
  PERFORM runtime.plan_update_risk(v_plan, p_args->'risk');
  PERFORM runtime.plan_update_tasks(v_plan, p_args, a.tainted);
  RETURN jsonb_build_object('plan', runtime.plan_summary(v_plan.id));
END $$;
-- Ownership and grants: every function is owned by runtime_owner and closed to PUBLIC.
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'runtime'::regnamespace
      AND p.proname IN ('plan_new_id', 'plan_text_ok', 'plan_paths_ok', 'plan_risk_ok',
        'plan_task_valid', 'plan_fields_ok', 'plan_actor', 'plan_load', 'plan_summary',
        'plan_limit', 'plan_put_tasks', 'plan_task_ids', 'plan_update_fields', 'plan_update_base',
        'plan_update_remote', 'plan_update_risk', 'plan_update_tasks', 'plan_create', 'plan_update')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO runtime_owner', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION runtime.plan_create(public.ulid, jsonb, boolean) TO agent_worker_plan;
GRANT EXECUTE ON FUNCTION runtime.plan_update(public.ulid, jsonb, boolean) TO agent_worker_plan;
