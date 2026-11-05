-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- The size of an agent's isolated VM. computer.agent_settings holds what the user asked for: NULL
-- means the deployment default, and a shared VM ignores all three. Bounds are the runtime's to
-- check, against caps from its configuration. size_failure says why a cold boot at the stored size
-- failed: while it is set, boots fall back to the last booted vCPUs and memory, so a size that cannot
-- boot is not retried in a loop. Saving a new size or asking for a restart clears it.
-- computer.vm records what the VM last cold-booted at, as image_digest does for its image. A
-- snapshot restore keeps the size it was taken at. NULL until such a boot.
-- computer_service reads and writes these through its table grants (0028, 0037, 0042), and
-- platform_api_reader can read agent_settings through its table grant (0037).
ALTER TABLE computer.agent_settings
  ADD COLUMN IF NOT EXISTS vcpus int CHECK (vcpus > 0),
  ADD COLUMN IF NOT EXISTS mem_mib int CHECK (mem_mib > 0),
  ADD COLUMN IF NOT EXISTS workspace_gib int CHECK (workspace_gib > 0),
  ADD COLUMN IF NOT EXISTS size_failure text;

ALTER TABLE computer.vm
  ADD COLUMN IF NOT EXISTS booted_vcpus int,
  ADD COLUMN IF NOT EXISTS booted_mem_mib int,
  ADD COLUMN IF NOT EXISTS booted_workspace_gib int;
