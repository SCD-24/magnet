-- Owning component: operational-store (the plan functions request_review and record_review, and
-- the review marks of the agent runtime; additive, idempotent).
-- Built on the helpers of 0179 and 0180. A review covers base_sha..commit of a plan and is bound
-- to the reviewer sub-agent the runtime starts for it: only that sub-agent's own task records it.
-- 1. runtime.sub_agent gains preload_skills (boolean NOT NULL DEFAULT false).
-- 2. runtime_service reads runtime.plan_review; no other table grant.
-- 3. Helpers: plain functions owned by runtime_owner, EXECUTE granted to nobody.
-- 4. runtime.plan_request_review and runtime.plan_record_review, EXECUTE only for
--    agent_worker_plan. Each calls plan_actor first and uses its `tainted`, never p_tainted
--    itself; a row into which a call writes model text is marked tainted when that value is true.
-- 5. runtime.plan_review_started, runtime.plan_review_refused and runtime.plan_review_ended,
--    EXECUTE only for runtime_service. They derive the user from app.user_id and everything else
--    from a task id.
-- A refusal is RAISE EXCEPTION (SQLSTATE P0001) whose message is exactly one plan error code.
-- Lock order: the runtime.plan row FOR UPDATE, then its review rows; never a review row first.

-- 1. Sub-agent column.
ALTER TABLE runtime.sub_agent ADD COLUMN IF NOT EXISTS preload_skills boolean NOT NULL DEFAULT false;

-- 2. Grant.
GRANT SELECT ON runtime.plan_review TO runtime_service;

-- 3. Helpers. The arguments of a request on the plan p_plan: an open plan, a 40-hex commit and a
-- context of at most 2000 characters ('plan_invalid'), and a base that is set and differs from the
-- commit ('plan_review_range'), so the table CHECK is never the one that answers.
CREATE OR REPLACE FUNCTION runtime.plan_review_args(p_plan runtime.plan, p_args jsonb)
RETURNS void LANGUAGE plpgsql STABLE SET search_path = pg_catalog, runtime, public AS $$
BEGIN
  IF p_plan.status <> 'open' THEN RAISE EXCEPTION 'plan_not_open'; END IF;
  IF NOT coalesce(jsonb_typeof(p_args->'commit') = 'string'
       AND p_args->>'commit' ~ '^[0-9a-f]{40}$'
       AND (p_args->'context' IS NULL OR (jsonb_typeof(p_args->'context') = 'string'
         AND char_length(p_args->>'context') <= 2000)), false) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  IF p_plan.base_sha IS NULL OR p_plan.base_sha = p_args->>'commit' THEN
    RAISE EXCEPTION 'plan_review_range';
  END IF;
END $$;

-- The earlier reviews of p_plan before a new one, each locked after the plan row: a requested one
-- is superseded (failed); a running one whose reviewer row still runs refuses the request
-- ('plan_review_running'), else it fails too. 'plan_cap' when the plan holds 20 reviews.
CREATE OR REPLACE FUNCTION runtime.plan_review_supersede(p_plan runtime.plan) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
DECLARE max_reviews constant integer := 20; -- PLAN_MAX_REVIEWS of the plan contract.
BEGIN
  PERFORM 1 FROM runtime.plan_review r
  WHERE r.plan_id = p_plan.id AND r.user_id = p_plan.user_id
    AND r.status IN ('requested', 'running')
  ORDER BY r.id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM runtime.plan_review r JOIN runtime.sub_agent s
               ON s.id = r.sub_agent_id AND s.user_id = r.user_id
             WHERE r.plan_id = p_plan.id AND r.user_id = p_plan.user_id
               AND r.status = 'running' AND s.status = 'running') THEN
    RAISE EXCEPTION 'plan_review_running';
  END IF;
  UPDATE runtime.plan_review SET status = 'failed'
  WHERE plan_id = p_plan.id AND user_id = p_plan.user_id AND status IN ('requested', 'running');
  IF (SELECT count(*) FROM runtime.plan_review r
      WHERE r.plan_id = p_plan.id AND r.user_id = p_plan.user_id) >= max_reviews THEN
    RAISE EXCEPTION 'plan_cap';
  END IF;
END $$;

-- One finding: severity, text of 1..4000 characters, optionally a file of 1..300 characters and
-- a line above 0; no other key.
CREATE OR REPLACE FUNCTION runtime.plan_finding_ok(p jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, runtime AS $$
  SELECT CASE WHEN jsonb_typeof(p) = 'object' AND p ?& ARRAY['severity', 'text'] THEN
    (SELECT bool_and(CASE e.key
        WHEN 'severity' THEN e.value IN ('"blocking"', '"major"', '"minor"')
        WHEN 'text' THEN runtime.plan_text_ok(e.value, 4000)
        WHEN 'file' THEN runtime.plan_text_ok(e.value, 300)
        WHEN 'line' THEN jsonb_typeof(e.value) = 'number' AND e.value::text ~ '^[1-9][0-9]{0,8}$'
        ELSE false END) FROM jsonb_each(p) e)
  ELSE false END
$$;

-- The arguments of a record: a verdict, a summary of 1..4000 characters and an array of valid
-- findings (none when absent), else 'plan_invalid'. More than 200 findings in one call, or more
-- than 200 on the plan with these, is 'plan_cap'. A pass holds no blocking finding.
CREATE OR REPLACE FUNCTION runtime.plan_record_args(p_plan runtime.plan, p_args jsonb)
RETURNS void LANGUAGE plpgsql STABLE SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  max_findings constant integer := 200; -- PLAN_MAX_FINDINGS of the plan contract.
  v_findings jsonb := coalesce(p_args->'findings', '[]'::jsonb);
BEGIN
  IF jsonb_typeof(v_findings) <> 'array' OR NOT coalesce(p_args->'verdict' IN ('"pass"',
       '"changes_requested"') AND runtime.plan_text_ok(p_args->'summary', 4000), false) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  IF jsonb_array_length(v_findings) > max_findings THEN RAISE EXCEPTION 'plan_cap'; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_findings) e WHERE NOT runtime.plan_finding_ok(e))
     OR (p_args->>'verdict' = 'pass'
       AND jsonb_path_exists(v_findings, '$[*] ? (@.severity == "blocking")')) THEN
    RAISE EXCEPTION 'plan_invalid';
  END IF;
  IF (SELECT count(*) FROM runtime.plan_finding f
      WHERE f.plan_id = p_plan.id AND f.user_id = p_plan.user_id)
     + jsonb_array_length(v_findings) > max_findings THEN
    RAISE EXCEPTION 'plan_cap';
  END IF;
END $$;

-- The reviewer row of a child task under app.user_id: the one runtime.sub_agent row of that task
-- when it carries a review, else NULL (no row, an ordinary sub-agent, or more than one row).
CREATE OR REPLACE FUNCTION runtime.plan_reviewer_of(p_child_task_id public.ulid)
RETURNS runtime.sub_agent LANGUAGE plpgsql STABLE SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  s runtime.sub_agent;
BEGIN
  IF (SELECT count(*) FROM runtime.sub_agent x
      WHERE x.child_task_id = p_child_task_id AND x.user_id = v_user) <> 1 THEN
    RETURN NULL;
  END IF;
  SELECT x.* INTO s FROM runtime.sub_agent x
  WHERE x.child_task_id = p_child_task_id AND x.user_id = v_user AND x.review_id IS NOT NULL;
  RETURN s;
END $$;

-- Locks the plan row of p_agent, then the review row of that plan, under app.user_id, and returns
-- the review; NULL when either is missing.
CREATE OR REPLACE FUNCTION runtime.plan_review_lock(
  p_plan_id public.ulid, p_review_id public.ulid, p_agent public.ulid)
RETURNS runtime.plan_review LANGUAGE plpgsql SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  r runtime.plan_review;
BEGIN
  PERFORM 1 FROM runtime.plan p
  WHERE p.id = p_plan_id AND p.user_id = v_user AND p.agent_id = p_agent FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT x.* INTO r FROM runtime.plan_review x
  WHERE x.id = p_review_id AND x.plan_id = p_plan_id AND x.user_id = v_user FOR UPDATE;
  RETURN r;
END $$;

-- 4. plan_request_review -> {review_id, plan}. The lead asks for a review of base_sha..commit of
-- an open plan; the runtime then starts the reviewer. Commit and base never change afterwards.
CREATE OR REPLACE FUNCTION runtime.plan_request_review(
  p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, p_tainted);
  v_plan runtime.plan;
  v_id public.ulid := runtime.plan_new_id();
BEGIN
  IF a.sub_agent_id IS NOT NULL THEN RAISE EXCEPTION 'plan_lead_only'; END IF;
  v_plan := runtime.plan_load(runtime.plan_arg_id(p_args), a, true);
  PERFORM runtime.plan_review_args(v_plan, p_args);
  PERFORM runtime.plan_review_supersede(v_plan);
  INSERT INTO runtime.plan_review (id, plan_id, user_id, commit_sha, base_sha, context, status,
    tainted)
  VALUES (v_id, v_plan.id, a.user_id, p_args->>'commit', v_plan.base_sha,
    coalesce(p_args->>'context', ''), 'requested', a.tainted);
  RETURN jsonb_build_object('review_id', v_id, 'plan', runtime.plan_summary(v_plan.id));
END $$;

-- plan_record_review -> {review_id, verdict, findings}. The reviewer records the verdict of its
-- own review, once: the review is the one of the caller's sub-agent row, never one p_args names,
-- and it must be running under that row. The plan row is not changed.
CREATE OR REPLACE FUNCTION runtime.plan_record_review(
  p_task_id public.ulid, p_args jsonb, p_tainted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  a runtime.plan_caller := runtime.plan_actor(p_task_id, p_tainted);
  v_plan runtime.plan;
  r runtime.plan_review;
  v_findings jsonb := coalesce(p_args->'findings', '[]'::jsonb);
BEGIN
  IF a.review_id IS NULL THEN RAISE EXCEPTION 'plan_reviewer_only'; END IF;
  v_plan := runtime.plan_load(a.sub_plan_id, a, true);
  SELECT x.* INTO r FROM runtime.plan_review x
  WHERE x.id = a.review_id AND x.plan_id = v_plan.id AND x.user_id = a.user_id FOR UPDATE;
  IF r.id IS NULL OR r.sub_agent_id <> a.sub_agent_id THEN
    RAISE EXCEPTION 'plan_reviewer_only';
  END IF;
  IF r.status <> 'running' THEN RAISE EXCEPTION 'plan_review_state'; END IF;
  IF r.sub_agent_id IS NULL THEN RAISE EXCEPTION 'plan_reviewer_only'; END IF;
  PERFORM runtime.plan_record_args(v_plan, p_args);
  INSERT INTO runtime.plan_finding (id, plan_id, user_id, review_id, severity, file, line, text,
    status, tainted)
  SELECT runtime.plan_new_id(), v_plan.id, a.user_id, r.id, e->>'severity', e->>'file',
    (e->>'line')::integer, e->>'text', 'open', a.tainted
  FROM jsonb_array_elements(v_findings) e;
  UPDATE runtime.plan_review SET verdict = p_args->>'verdict', summary = p_args->>'summary',
    status = 'recorded', recorded_at = now(), tainted = tainted OR a.tainted
  WHERE id = r.id AND plan_id = v_plan.id AND user_id = a.user_id;
  RETURN jsonb_build_object('review_id', r.id, 'verdict', p_args->>'verdict',
    'findings', jsonb_array_length(v_findings));
END $$;

-- 5. plan_review_started: the runtime started the reviewer of a child task. Its requested review,
-- on a plan of the reviewer's agent, becomes running under that sub-agent row; anything else is
-- 'plan_review_state'.
CREATE OR REPLACE FUNCTION runtime.plan_review_started(p_child_task_id public.ulid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  s runtime.sub_agent := runtime.plan_reviewer_of(p_child_task_id);
  r runtime.plan_review;
BEGIN
  IF s.id IS NULL THEN RAISE EXCEPTION 'plan_review_state'; END IF;
  r := runtime.plan_review_lock(s.plan_id, s.review_id, s.agent_id);
  IF r.id IS NULL OR r.status <> 'requested' THEN RAISE EXCEPTION 'plan_review_state'; END IF;
  UPDATE runtime.plan_review SET status = 'running', sub_agent_id = s.id
  WHERE id = r.id AND plan_id = r.plan_id AND user_id = r.user_id;
END $$;

-- plan_review_refused: the runtime did not start a reviewer for the review. A requested review on
-- a plan of the agent that owns p_parent_task_id becomes failed. Returns whether a row changed.
CREATE OR REPLACE FUNCTION runtime.plan_review_refused(
  p_parent_task_id public.ulid, p_review_id public.ulid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_agent public.ulid := (SELECT t.owner_agent_id FROM runtime.task t
    WHERE t.id = p_parent_task_id AND t.user_id = v_user);
  v_plan public.ulid := (SELECT x.plan_id FROM runtime.plan_review x
    WHERE x.id = p_review_id AND x.user_id = v_user);
  r runtime.plan_review;
BEGIN
  IF v_agent IS NULL OR v_plan IS NULL THEN RETURN false; END IF;
  r := runtime.plan_review_lock(v_plan, p_review_id, v_agent);
  IF r.id IS NULL OR r.status <> 'requested' THEN RETURN false; END IF;
  UPDATE runtime.plan_review SET status = 'failed'
  WHERE id = r.id AND plan_id = r.plan_id AND user_id = r.user_id;
  RETURN true;
END $$;

-- plan_review_ended: the reviewer of a child task ended. Its review, still running under that
-- sub-agent row, becomes failed; a recorded review and a task that is not a reviewer's change
-- nothing. Returns whether a row changed.
CREATE OR REPLACE FUNCTION runtime.plan_review_ended(p_child_task_id public.ulid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, runtime, public AS $$
DECLARE
  s runtime.sub_agent := runtime.plan_reviewer_of(p_child_task_id);
  r runtime.plan_review;
BEGIN
  IF s.id IS NULL THEN RETURN false; END IF;
  r := runtime.plan_review_lock(s.plan_id, s.review_id, s.agent_id);
  IF r.id IS NULL OR r.status <> 'running' OR r.sub_agent_id IS DISTINCT FROM s.id THEN
    RETURN false;
  END IF;
  UPDATE runtime.plan_review SET status = 'failed'
  WHERE id = r.id AND plan_id = r.plan_id AND user_id = r.user_id;
  RETURN true;
END $$;

-- Ownership and grants: every function is owned by runtime_owner and closed to PUBLIC.
DO $$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'runtime'::regnamespace
      AND p.proname IN ('plan_review_args', 'plan_review_supersede', 'plan_finding_ok',
        'plan_record_args', 'plan_reviewer_of', 'plan_review_lock', 'plan_request_review',
        'plan_record_review', 'plan_review_started', 'plan_review_refused', 'plan_review_ended')
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO runtime_owner', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION runtime.plan_request_review(public.ulid, jsonb, boolean)
  TO agent_worker_plan;
GRANT EXECUTE ON FUNCTION runtime.plan_record_review(public.ulid, jsonb, boolean)
  TO agent_worker_plan;
GRANT EXECUTE ON FUNCTION runtime.plan_review_started(public.ulid) TO runtime_service;
GRANT EXECUTE ON FUNCTION runtime.plan_review_refused(public.ulid, public.ulid) TO runtime_service;
GRANT EXECUTE ON FUNCTION runtime.plan_review_ended(public.ulid) TO runtime_service;
