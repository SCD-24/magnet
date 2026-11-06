-- Owning component: policy-engine (gate switch storage; additive, idempotent).
-- policy.agent_gate_override.skip_all: one agent's skip-all, set by the user for themselves. A
-- missing row, and every existing row, is off. It lifts what the user's skip-all lifts (0100) and
-- the taint ask, for that agent only. It is independent of "enabled" (the web-content override).
-- Ownership, row-level security and grants are those of the table (0100); nothing changes there.
ALTER TABLE policy.agent_gate_override
  ADD COLUMN IF NOT EXISTS skip_all boolean NOT NULL DEFAULT false;
