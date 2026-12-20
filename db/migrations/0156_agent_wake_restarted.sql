ALTER TABLE computer.agent_wake ADD COLUMN IF NOT EXISTS restarted_at bigint NOT NULL DEFAULT 0;
