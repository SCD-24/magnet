-- Owning component: operational-store (runtime.task wrap-up request; additive, idempotent).
-- Refs #884 (B2a, step 1 of 2). A coordinator that is about to give up on a delegate or sub-agent
-- asks it to wrap up first: runtime.task.wrap_up_requested_at is set once, by agent-runtime, on the
-- child's task row. Nothing reads it yet in this change; the worker will read it at a round boundary
-- (B2b) and then write its handover as an ordinary reply.
-- The flag can only shorten a child's work: it carries no tool, wake or time.
-- agent_worker_writer gets SELECT on this one column, no write (rows stay filtered by runtime.task's
-- tenant_isolation); runtime_service already has table-level SELECT and UPDATE (0012). The column is
-- nullable with no default, so existing rows and tasks never asked read as NULL.
-- Locks: ALTER TABLE takes an ACCESS EXCLUSIVE lock on runtime.task until this migration commits;
-- adding a nullable column is a catalog change only, and lock_timeout bounds the wait (on a timeout
-- the transaction rolls back and the next migrate run retries the file).
SET LOCAL lock_timeout = '5s';

ALTER TABLE runtime.task ADD COLUMN IF NOT EXISTS wrap_up_requested_at timestamptz;

GRANT SELECT (wrap_up_requested_at) ON runtime.task TO agent_worker_writer;
