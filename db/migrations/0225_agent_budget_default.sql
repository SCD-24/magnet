-- Owning component: operational-store (per-user default spend budget; additive, idempotent).
-- One optional row per user holds the default daily and/or monthly USD limit (micro-dollars) for
-- that user's agents. No row = the deployment default applies; a row with both limits NULL = the
-- user chose no limit. Platform API writes it; the Agent Worker reads it. An agent that should go
-- back to the default has its runtime.agent_budget row deleted, so platform_api_budgets may now
-- DELETE from that table too (0045 granted INSERT and UPDATE only).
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
