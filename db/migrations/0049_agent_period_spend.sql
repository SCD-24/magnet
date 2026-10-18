-- Owning component: operational-store (one period-spend query shared by budget enforcement and
-- the budget API; additive, idempotent).
-- usage.agent_period_spend sums an agent's step.model_call cost for the budget day or month in a
-- timezone. The Agent Worker calls it before every gateway call and Platform API calls it for
-- GET /v1/agents/{id}/budget, so both always agree on "today", "this month" and what counts.
--
-- SECURITY INVOKER on purpose: the caller's own privileges and row-level security decide what it
-- sees (tenant isolation by app.user_id; the worker's policy still limits it to step.model_call
-- events). The explicit user_id filter keeps the (user_id, agent_id, type, occurred_at) index in
-- play. Never give it definer rights.
--
-- Returns one row: spent = micro-dollars summed over the period (estimated calls included, so
-- enforcement is conservative), estimated = the part of spent that came from estimated costs, and
-- complete = false when any counted call was unpriced or estimated (spent is then a floor, or
-- partly an estimate).
CREATE SCHEMA IF NOT EXISTS usage;
GRANT USAGE ON SCHEMA usage TO agent_worker_writer, platform_api_budgets;

CREATE OR REPLACE FUNCTION usage.agent_period_spend(
  p_agent_id text,
  p_period text,
  p_timezone text,
  p_at timestamptz DEFAULT now()
) RETURNS TABLE (spent bigint, estimated bigint, complete boolean)
LANGUAGE plpgsql STABLE SECURITY INVOKER
AS $$
DECLARE
  v_start timestamptz;
BEGIN
  IF p_period NOT IN ('day', 'month') THEN
    RAISE EXCEPTION 'invalid period %, expected day or month', p_period
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  v_start := date_trunc(p_period, p_at AT TIME ZONE p_timezone) AT TIME ZONE p_timezone;
  RETURN QUERY
  SELECT coalesce(sum((e.payload->>'costUsdMicros')::bigint), 0)::bigint,
    coalesce(sum((e.payload->>'costUsdMicros')::bigint)
      FILTER (WHERE coalesce((e.payload->>'costEstimated')::boolean, false)), 0)::bigint,
    coalesce(bool_and(coalesce((e.payload->>'pricingKnown')::boolean, false)
      AND NOT coalesce((e.payload->>'costEstimated')::boolean, false)), true)
  FROM event_log.event e
  WHERE e.user_id = current_setting('app.user_id', true)
    AND e.agent_id = p_agent_id
    AND e.type = 'step.model_call'
    AND e.occurred_at >= v_start;
END
$$;

-- Only the two callers may run it (EXECUTE defaults to PUBLIC).
REVOKE ALL ON FUNCTION usage.agent_period_spend(text, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION usage.agent_period_spend(text, text, text, timestamptz)
  TO agent_worker_writer, platform_api_budgets;
