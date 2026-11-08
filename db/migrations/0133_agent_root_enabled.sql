-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- Whether the agent may run computer.exec_root (0132), a shell command as root in its VM. Off by
-- default: the user turns it on per agent, and the runtime refuses exec_root while it is false.
-- computer_service reads and writes it through its table grants (0028, 0037, 0042), and
-- platform_api_reader can read it through its table grant (0037).
ALTER TABLE computer.agent_settings
  ADD COLUMN IF NOT EXISTS root_enabled boolean NOT NULL DEFAULT false;
