ALTER TABLE computer.agent_settings
  ADD COLUMN IF NOT EXISTS vcpus int CHECK (vcpus > 0),
  ADD COLUMN IF NOT EXISTS mem_mib int CHECK (mem_mib > 0),
  ADD COLUMN IF NOT EXISTS workspace_gib int CHECK (workspace_gib > 0),
  ADD COLUMN IF NOT EXISTS size_failure text;

ALTER TABLE computer.vm
  ADD COLUMN IF NOT EXISTS booted_vcpus int,
  ADD COLUMN IF NOT EXISTS booted_mem_mib int,
  ADD COLUMN IF NOT EXISTS booted_workspace_gib int;
