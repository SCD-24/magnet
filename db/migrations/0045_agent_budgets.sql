-- Owning component: operational-store (per-agent spend budgets; additive, idempotent).
-- One optional row per agent with a daily and/or monthly USD limit (micro-dollars) and the IANA
-- timezone that defines "today" and "this month". No row (or a NULL limit) = unlimited. Platform API
-- writes it; the Agent Worker reads it, plus the agent's step.model_call events, before every
-- gateway call (budgets read the same events as GET /v1/agents/{id}/usage).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_budgets') THEN
    CREATE ROLE platform_api_budgets NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'platform_api_budgets', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_api_budgets TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS runtime.agent_budget (
  user_id public.ulid NOT NULL,
  agent_id public.ulid PRIMARY KEY,
  daily_usd_micros bigint CHECK (daily_usd_micros > 0),
  monthly_usd_micros bigint CHECK (monthly_usd_micros > 0),
  timezone text NOT NULL DEFAULT 'UTC' CHECK (char_length(timezone) BETWEEN 1 AND 64),
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE runtime.agent_budget OWNER TO runtime_owner;
ALTER TABLE runtime.agent_budget ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.agent_budget FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.agent_budget;
CREATE POLICY tenant_isolation ON runtime.agent_budget
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (
    user_id = current_setting('app.user_id', true)
    AND agent_id IN (
      SELECT id FROM registry.agent WHERE owner_id = current_setting('app.user_id', true))
  );

-- The WITH CHECK above reads registry.agent as the invoking role. Budgets are never deleted.
GRANT USAGE ON SCHEMA runtime TO platform_api_budgets, agent_worker_writer;
GRANT USAGE ON SCHEMA registry TO platform_api_budgets;
GRANT SELECT (id, owner_id) ON registry.agent TO platform_api_budgets;
GRANT SELECT ON runtime.agent_budget TO platform_api_reader, platform_api_budgets,
  agent_worker_writer;
GRANT INSERT, UPDATE ON runtime.agent_budget TO platform_api_budgets;

-- The Agent Worker sums an agent's spend before calling the gateway, so it may now read
-- model-call summaries (and nothing else) from the event log. Tenant isolation still applies.
GRANT SELECT ON event_log.event TO agent_worker_writer;
DROP POLICY IF EXISTS agent_worker_select_types ON event_log.event;
CREATE POLICY agent_worker_select_types ON event_log.event
  AS RESTRICTIVE FOR SELECT TO agent_worker_writer
  USING (type = 'step.model_call');

-- Dev service role inherits the NOLOGIN role, only where it exists (also covers existing volumes,
-- since every migration runs once per database).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    GRANT platform_api_budgets TO magnet_platform_api;
  END IF;
END
$$;
