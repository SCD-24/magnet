-- Owning component: operational-store (agent-worker reads one task's status; additive, idempotent).
-- The agent worker's final write (reply, or a room turn's silent end) takes the task's end lock
-- (pg_advisory_xact_lock, the same one agent-runtime takes to record a user cancel), then reads the
-- task's status and writes nothing when it is 'cancelled'. agent_worker_writer already has USAGE
-- on schema runtime (0045); it gets only these two columns, no write, and rows stay filtered by
-- runtime.task's tenant_isolation.
GRANT SELECT (id, status) ON runtime.task TO agent_worker_writer;
