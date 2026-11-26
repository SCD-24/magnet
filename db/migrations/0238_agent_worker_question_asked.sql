-- Owning component: operational-store (adds the question.asked event type to one event_log.event
-- policy; additive, idempotent). The policy is re-created from its newest definition (0144) with
-- every predicate kept and only the new type added (#963).
-- agent_worker_insert_types (0144): Agent Worker appends question.asked (untrusted), an agent's
-- option question. The text is agent-written, so the trust is `untrusted`, like every event the
-- worker writes; the writer (services/agent-worker/src/questions/ask.ts) validates the payload and
-- takes user, thread, agent and task from the running step, never from model input.
-- Still no role may insert question.expired: agent-runtime will own it with the resume-on-answer
-- change (#958), as it owns the waiting task's timer. runtime_subscriber_read is unchanged here:
-- it admits a type only together with the subscriber that reads it, and nothing reads
-- question.answered yet.
-- Locks: DROP POLICY / CREATE POLICY take an ACCESS EXCLUSIVE lock on event_log.event until this
-- migration commits; nothing else here touches it, so it is short, and lock_timeout bounds the
-- wait (on a timeout the transaction rolls back and the next migrate run retries the file).
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS agent_worker_insert_types ON event_log.event;
CREATE POLICY agent_worker_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO agent_worker_writer
  WITH CHECK (
    type IN ('step.model_call', 'agent.reply', 'tool.outcome', 'tool.started', 'question.asked')
    AND trust = 'untrusted'
  );
