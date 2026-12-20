SET LOCAL lock_timeout = '5s';

ALTER TABLE runtime.thread_state ADD COLUMN IF NOT EXISTS summary_taint text[];
ALTER TABLE runtime.thread_state ADD COLUMN IF NOT EXISTS summary_taint_until timestamptz;

GRANT INSERT (summary_taint, summary_taint_until), UPDATE (summary_taint, summary_taint_until) ON runtime.thread_state TO runtime_service;
GRANT SELECT (summary_taint, summary_taint_until) ON runtime.thread_state TO agent_worker_writer, memory_engine_reader;
