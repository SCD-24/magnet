-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- Refs #884 (A2a). A keep-awake check that finds the program's log written to since the last look
-- is renewed by computer-runtime without a model turn, up to a cap in a row. The row keeps what that
-- needs, all in computer's own table:
--   minutes        what the agent last chose with start_program or keep_program_awake; the renewal
--                  is this long. NULL (legacy rows, run_job rows, rows restored after a cold boot)
--                  means the row is never renewed without the agent.
--   log_size,
--   log_mtime_ns   the size and the modification time (ns since the epoch) of the program's log file
--                  when it was last looked at; only metadata, never content. NULL until the first
--                  sweep after the agent's own renewal.
--   auto_renewals  renewals made without the agent since its last explicit one; the agent's own
--                  start_program or keep_program_awake sets it back to 0.
-- No new policy, grant or event type: computer_service already has SELECT, INSERT, UPDATE and DELETE
-- on the table under the tenant_isolation policy (0137).
ALTER TABLE computer.program_keep_awake ADD COLUMN IF NOT EXISTS minutes integer;
ALTER TABLE computer.program_keep_awake ADD COLUMN IF NOT EXISTS log_size bigint;
ALTER TABLE computer.program_keep_awake ADD COLUMN IF NOT EXISTS log_mtime_ns bigint;
ALTER TABLE computer.program_keep_awake
  ADD COLUMN IF NOT EXISTS auto_renewals integer NOT NULL DEFAULT 0;
