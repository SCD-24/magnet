-- Owning component: operational-store (the ship gate on the old ship path, and the user's gate
-- acknowledgement and switch; additive, idempotent).
-- D. runtime.plan_ship_gates (0181) replaced: one check added at its end. For an agent whose dev
--    setting requires the gate, every plan is 'plan_gate_not_passed', whatever its gate row says:
--    a gated plan is made ready to ship only by plan_gate_finish (0199), which never asks this
--    function for such an agent. So a previous release's worker that calls runtime.plan_ship
--    directly cannot make a gated agent's plan ready to ship, nor replay a pass of an older
--    commit after a reopen. Signature, STABLE, owner and grants are unchanged.
-- E. runtime.plan_gate_ack, SECURITY DEFINER, EXECUTE only for platform_api_plans: the user
--    acknowledges the check-defining files of exactly the commit they saw. The gate row's state
--    becomes passed, but the plan's status is not changed and is not a pass: only the next gate
--    run on that commit, with the same remote base, makes the plan ready to ship.
-- F. runtime.dev_agent_setting_set, SECURITY DEFINER, EXECUTE only for platform_api_plans: the
--    user switches the gate requirement and force-with-lease of one agent.
-- No agent role executes E or F. Every function is SET search_path = pg_catalog, runtime, public,
-- pg_temp (pg_temp last, so no temporary object shadows a name and TEMP needs no REVOKE) and
-- names every table, type and function of schemas runtime and public schema-qualified; built-in
-- functions and operators resolve in pg_catalog, which comes first.
-- The caller is never an argument: the user is app.user_id ('plan_not_found' without one) and
-- every statement carries it. A refusal is RAISE EXCEPTION (SQLSTATE P0001) whose message is
-- exactly one code: plan_not_found, plan_invalid, gate_not_waiting, gate_changed.
-- Lock order: the runtime.plan row FOR UPDATE, then the plan_gate row.

-- D. plan_ship without a result: the gates an open plan passes before it is ready to ship.
CREATE OR REPLACE FUNCTION runtime.plan_ship_gates(p_plan runtime.plan) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, runtime, public, pg_temp AS $$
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
  IF runtime.agent_requires_gate(p_plan.user_id, p_plan.agent_id) THEN
    RAISE EXCEPTION 'plan_gate_not_passed';
  END IF;
END $$;
ALTER FUNCTION runtime.plan_ship_gates(runtime.plan) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.plan_ship_gates(runtime.plan) FROM PUBLIC;

-- E. plan_gate_ack -> {state, commit, acked_at}. The plan must not be shipped or abandoned and the
-- gate must wait for the acknowledgement ('gate_not_waiting'), and be the one of p_commit
-- ('gate_changed'). The gate row then passes and its check_files clause is ok.
CREATE OR REPLACE FUNCTION runtime.plan_gate_ack(p_plan_id public.ulid, p_commit text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_status text;
  v_gate runtime.plan_gate;
BEGIN
  IF coalesce(v_user, '') = '' THEN RAISE EXCEPTION 'plan_not_found' USING ERRCODE = 'P0001'; END IF;
  SELECT p.status INTO v_status FROM runtime.plan p
  WHERE p.id = p_plan_id AND p.user_id = v_user FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'plan_not_found' USING ERRCODE = 'P0001'; END IF;
  IF v_status IN ('shipped', 'abandoned') THEN
    RAISE EXCEPTION 'gate_not_waiting' USING ERRCODE = 'P0001';
  END IF;
  SELECT g.* INTO v_gate FROM runtime.plan_gate g
  WHERE g.plan_id = p_plan_id AND g.user_id = v_user FOR UPDATE;
  IF v_gate.plan_id IS NULL OR v_gate.state <> 'needs_ack' THEN
    RAISE EXCEPTION 'gate_not_waiting' USING ERRCODE = 'P0001';
  END IF;
  IF p_commit IS DISTINCT FROM v_gate.commit_sha THEN
    RAISE EXCEPTION 'gate_changed' USING ERRCODE = 'P0001';
  END IF;
  UPDATE runtime.plan_gate g SET acked_commit = g.commit_sha, acked_at = now(), state = 'passed',
    clauses = (SELECT jsonb_agg(CASE WHEN c->>'id' = 'check_files' THEN c
        || jsonb_build_object('ok', true, 'detail', 'acknowledged by the user') ELSE c END
        ORDER BY o) FROM jsonb_array_elements(g.clauses) WITH ORDINALITY x(c, o))
  WHERE g.plan_id = p_plan_id AND g.user_id = v_user
  RETURNING g.* INTO v_gate;
  RETURN jsonb_build_object('state', v_gate.state, 'commit', v_gate.commit_sha,
    'acked_at', v_gate.acked_at);
END $$;

-- F. dev_agent_setting_set -> the setting row. NULL leaves a field as it is (false for a new row).
CREATE OR REPLACE FUNCTION runtime.dev_agent_setting_set(
  p_agent_id public.ulid, p_require_gate boolean, p_force_with_lease boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_row runtime.dev_agent_setting;
BEGIN
  IF coalesce(v_user, '') = '' THEN RAISE EXCEPTION 'plan_not_found' USING ERRCODE = 'P0001'; END IF;
  IF p_agent_id IS NULL THEN RAISE EXCEPTION 'plan_invalid' USING ERRCODE = 'P0001'; END IF;
  INSERT INTO runtime.dev_agent_setting AS s (user_id, agent_id, require_gate, force_with_lease,
    updated_at)
  VALUES (v_user, p_agent_id, coalesce(p_require_gate, false), coalesce(p_force_with_lease, false),
    now())
  ON CONFLICT (user_id, agent_id) DO UPDATE
    SET require_gate = coalesce(p_require_gate, s.require_gate),
      force_with_lease = coalesce(p_force_with_lease, s.force_with_lease), updated_at = now()
  WHERE s.user_id = v_user
  RETURNING s.* INTO v_row;
  RETURN to_jsonb(v_row);
END $$;

-- Ownership and grants: owned by runtime_owner, closed to PUBLIC, run by the Platform API.
ALTER FUNCTION runtime.plan_gate_ack(public.ulid, text) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.plan_gate_ack(public.ulid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.plan_gate_ack(public.ulid, text) TO platform_api_plans;
ALTER FUNCTION runtime.dev_agent_setting_set(public.ulid, boolean, boolean) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.dev_agent_setting_set(public.ulid, boolean, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.dev_agent_setting_set(public.ulid, boolean, boolean)
  TO platform_api_plans;
