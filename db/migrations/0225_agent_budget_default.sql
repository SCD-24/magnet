CREATE TABLE IF NOT EXISTS runtime.agent_budget_default (
  user_id public.ulid PRIMARY KEY,
  daily_usd_micros bigint CHECK (daily_usd_micros > 0),
  monthly_usd_micros bigint CHECK (monthly_usd_micros > 0),
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE runtime.agent_budget_default OWNER TO runtime_owner;
ALTER TABLE runtime.agent_budget_default ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.agent_budget_default FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.agent_budget_default;
CREATE POLICY tenant_isolation ON runtime.agent_budget_default
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT SELECT ON runtime.agent_budget_default TO platform_api_reader, platform_api_budgets,
  agent_worker_writer;
GRANT INSERT, UPDATE, DELETE ON runtime.agent_budget_default TO platform_api_budgets;
GRANT DELETE ON runtime.agent_budget TO platform_api_budgets;
