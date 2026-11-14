-- Owning component: policy-engine (policy schema); a column-level grant to computer-runtime,
-- additive, idempotent.
-- The Computer Runtime counts an agent's own restart of a program in a continuation against the
-- program's restart cap. It judges that from the reason the Policy Guard wrote on the decision
-- (restart_continuation), never from the request, which the agent can reach. Read only that one
-- column alongside 0043's and 0048's: no other column of the decision opens to computer_service.
GRANT SELECT (reason) ON policy.policy_decision TO computer_service;
