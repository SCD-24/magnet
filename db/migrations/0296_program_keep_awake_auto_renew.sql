ALTER TABLE computer.program_keep_awake ADD COLUMN IF NOT EXISTS minutes integer;
ALTER TABLE computer.program_keep_awake ADD COLUMN IF NOT EXISTS log_size bigint;
ALTER TABLE computer.program_keep_awake ADD COLUMN IF NOT EXISTS log_mtime_ns bigint;
ALTER TABLE computer.program_keep_awake
  ADD COLUMN IF NOT EXISTS auto_renewals integer NOT NULL DEFAULT 0;
