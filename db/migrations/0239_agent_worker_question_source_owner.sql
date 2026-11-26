-- Owning component: operational-store (narrows one event_log.event policy and adds one read-only
-- column grant; idempotent). Follow-up of 0238 (#963), from the security review of #968.
-- agent_worker_insert_types (0238): every worker writer sets source = 'agent-worker' (EVENT_SOURCE in
-- services/agent-worker), and the newer policies of other roles pin their source the same way, so the
-- policy now pins it too. The predicate is otherwise 0238's, unchanged.
-- runtime.task.owner_agent_id: the question writer checks that the task it asks under is the asking
-- agent's own (askQuestion selects by id and owner_agent_id). Column-level and read only (0149 gave
-- id and status); rows stay filtered by runtime.task's tenant_isolation.
-- Locks: DROP POLICY / CREATE POLICY take an ACCESS EXCLUSIVE lock on event_log.event until this
-- migration commits; nothing else here touches it, so it is short, and lock_timeout bounds the wait
-- (on a timeout the transaction rolls back and the next migrate run retries the file).
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS agent_worker_insert_types ON event_log.event;
CREATE POLICY agent_worker_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO agent_worker_writer
  WITH CHECK (
    type IN ('step.model_call', 'agent.reply', 'tool.outcome', 'tool.started', 'question.asked')
    AND trust = 'untrusted'
    AND source = 'agent-worker'
  );

GRANT SELECT (owner_agent_id) ON runtime.task TO agent_worker_writer;
