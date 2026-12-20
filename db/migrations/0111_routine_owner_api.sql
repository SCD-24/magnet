REVOKE INSERT, UPDATE, DELETE ON scheduling.routine FROM agent_worker_routines;

GRANT USAGE ON SCHEMA policy TO platform_api_routines;
GRANT SELECT (id, user_id, agent_id, task_id, request_id, tool_ref, action_hash, outcome,
              decided_at, superseded_at)
  ON policy.policy_decision TO platform_api_routines;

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
