-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- ExecuteComputerAction: the Computer Runtime executes a computer action only after re-checking
-- the Policy Guard's ALLOW decision. It reads that decision (tenant-isolated by app.user_id) and
-- records each decision it executed, so one decision can run exactly once.

-- Read access to the decision, limited to the columns the re-check needs. Row-level security on
-- policy.policy_decision still applies: only the current app.user_id's rows are visible.
GRANT USAGE ON SCHEMA policy TO computer_service;
GRANT SELECT (id, user_id, agent_id, task_id, request_id, tool_ref, action_hash, outcome,
              decided_at)
  ON policy.policy_decision TO computer_service;

-- One row per executed decision; the primary key makes a second execution a duplicate.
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

-- computer_service may also append computer.action_executed and computer.action_refused events
-- (system, from computer-runtime). Restrictive policies are ANDed, so this replaces 0042's single
-- policy with one that keeps its two shapes and adds the two types.
DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;
CREATE POLICY computer_service_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO computer_service
  WITH CHECK (
    (type IN ('computer.state_changed', 'computer.control_changed', 'computer.settings_changed',
              'computer.action_executed', 'computer.action_refused')
      AND trust = 'system' AND source = 'computer-runtime')
    OR (type LIKE 'shared_file.%' AND trust = 'untrusted' AND source LIKE 'agent:%')
  );
