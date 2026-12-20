ALTER TABLE policy.policy_decision ADD COLUMN IF NOT EXISTS superseded_at timestamptz;

CREATE INDEX IF NOT EXISTS policy_decision_task_request_idx
  ON policy.policy_decision (task_id, request_id);

CREATE UNIQUE INDEX IF NOT EXISTS policy_decision_one_live_allow_per_request
  ON policy.policy_decision (request_id) WHERE outcome = 'allow' AND superseded_at IS NULL;
DROP INDEX IF EXISTS policy.policy_decision_one_allow_per_request;

GRANT SELECT (superseded_at) ON policy.policy_decision TO computer_service;

ALTER TABLE computer.action_execution ADD COLUMN IF NOT EXISTS result_summary text;
ALTER TABLE computer.action_execution ADD COLUMN IF NOT EXISTS finished_at timestamptz;

GRANT USAGE ON SCHEMA computer TO policy_owner;
GRANT SELECT (decision_id, user_id) ON computer.action_execution TO policy_owner;
