GRANT USAGE ON SCHEMA policy TO computer_service;
GRANT SELECT (id, user_id, agent_id, task_id, request_id, tool_ref, action_hash, outcome,
              decided_at)
  ON policy.policy_decision TO computer_service;

CREATE TABLE IF NOT EXISTS computer.action_execution (
  decision_id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  executed_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL
);

ALTER TABLE computer.action_execution OWNER TO computer_owner;
ALTER TABLE computer.action_execution ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.action_execution FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.action_execution;
CREATE POLICY tenant_isolation ON computer.action_execution
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT USAGE ON SCHEMA computer TO computer_service;
GRANT SELECT, INSERT, UPDATE ON computer.action_execution TO computer_service;

DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;
CREATE POLICY computer_service_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO computer_service
  WITH CHECK (
    (type IN ('computer.state_changed', 'computer.control_changed', 'computer.settings_changed',
              'computer.action_executed', 'computer.action_refused')
      AND trust = 'system' AND source = 'computer-runtime')
    OR (type LIKE 'shared_file.%' AND trust = 'untrusted' AND source LIKE 'agent:%')
  );
