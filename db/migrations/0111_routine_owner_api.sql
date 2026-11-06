-- Owning component: operational-store (agent routine mutations via platform-api; additive, idempotent).
-- Agent-initiated routine mutations move from agent-worker to platform-api. The worker keeps
-- read access (list, the per-step environment block) but no longer writes scheduling.routine;
-- 0071's schema USAGE, registry.agent SELECT and role membership stay.
REVOKE INSERT, UPDATE, DELETE ON scheduling.routine FROM agent_worker_routines;

-- platform-api re-checks the Policy Guard's stored ALLOW decision before it mutates a routine.
-- Read access is limited to the columns the re-check needs (same list as 0043 and 0048 give
-- computer_service). Row-level security on policy.policy_decision still applies: only the
-- current app.user_id's rows are visible.
GRANT USAGE ON SCHEMA policy TO platform_api_routines;
GRANT SELECT (id, user_id, agent_id, task_id, request_id, tool_ref, action_hash, outcome,
              decided_at, superseded_at)
  ON policy.policy_decision TO platform_api_routines;

-- One row per executed decision; the primary key makes a second execution a duplicate, and
-- result holds what the first execution returned so a replay can answer with it.
CREATE TABLE IF NOT EXISTS scheduling.routine_action (
  decision_id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  result jsonb NOT NULL,
  executed_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE scheduling.routine_action OWNER TO scheduling_owner;
ALTER TABLE scheduling.routine_action ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduling.routine_action FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON scheduling.routine_action;
CREATE POLICY tenant_isolation ON scheduling.routine_action
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT SELECT, INSERT ON scheduling.routine_action TO platform_api_routines;
