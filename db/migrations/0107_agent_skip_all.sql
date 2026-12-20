ALTER TABLE policy.agent_gate_override
  ADD COLUMN IF NOT EXISTS skip_all boolean NOT NULL DEFAULT false;
