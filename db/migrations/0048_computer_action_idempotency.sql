-- Owning component: policy-engine (policy schema) and computer-runtime (computer schema);
-- additive, idempotent.
-- Computer actions run at most once across retries: ProposeAction is idempotent on
-- (task_id, request_id), a decision that expired without ever executing is superseded by a fresh
-- one under the same request id, and the Computer Runtime records a redacted result summary so a
-- retried execution is answered from the record instead of running again.

-- A superseded decision is no longer the live answer for its request id. Only the guard sets it,
-- and only on an ALLOW that expired before the Computer Runtime executed it.
ALTER TABLE policy.policy_decision ADD COLUMN IF NOT EXISTS superseded_at timestamptz;

-- Lookup of the live decision for a proposal's (task_id, request_id).
CREATE INDEX IF NOT EXISTS policy_decision_task_request_idx
  ON policy.policy_decision (task_id, request_id);

-- At most one live ALLOW per request id. Replaces 0010's index, which also counted superseded
-- ALLOWs and would block the fresh decision that supersedes them.
CREATE UNIQUE INDEX IF NOT EXISTS policy_decision_one_live_allow_per_request
  ON policy.policy_decision (request_id) WHERE outcome = 'allow' AND superseded_at IS NULL;
DROP INDEX IF EXISTS policy.policy_decision_one_allow_per_request;

-- The Computer Runtime refuses a superseded decision: read the new column alongside 0043's.
GRANT SELECT (superseded_at) ON policy.policy_decision TO computer_service;

-- What a retried execution is answered from: the redacted outcome summary of the action (never
-- its arguments) and when it finished.
ALTER TABLE computer.action_execution ADD COLUMN IF NOT EXISTS result_summary text;
ALTER TABLE computer.action_execution ADD COLUMN IF NOT EXISTS finished_at timestamptz;

-- The guard decides whether an expired ALLOW may be superseded only if it was never executed, so
-- it reads which decisions have an execution row (row-level security still limits it to the
-- current app.user_id). The guard connects as a member of policy_owner.
GRANT USAGE ON SCHEMA computer TO policy_owner;
GRANT SELECT (decision_id, user_id) ON computer.action_execution TO policy_owner;
