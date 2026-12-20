ALTER TABLE computer.agent_settings
  ADD COLUMN IF NOT EXISTS root_enabled boolean NOT NULL DEFAULT false;
