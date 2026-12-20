SET LOCAL lock_timeout = '5s';

ALTER TABLE runtime.task ADD COLUMN IF NOT EXISTS wrap_up_requested_at timestamptz;

GRANT SELECT (wrap_up_requested_at) ON runtime.task TO agent_worker_writer;
