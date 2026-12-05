-- Owning component: operational-store (agent-runtime reads task.cancelled; additive, idempotent).
-- Refs #1428 (P5). agent-runtime's task.cancelled return subscriber tells the agent that messaged a
-- task when that task was cancelled instead of answering (a fixed notice with the cancel reason),
-- and reads those events across tenants, as the task.failed return subscriber reads its type.
-- 1. runtime_subscriber_read: re-created from its newest definition (0277) with every type kept
--    and task.cancelled added. Keep it in step with the runtime subscribers
--    (services/agent-runtime/src/subscriber-read-types.db.test.ts checks this file).
-- Locks: DROP POLICY / CREATE POLICY take an ACCESS EXCLUSIVE lock on event_log.event until this
-- migration commits; nothing else here touches it, so it is short, and lock_timeout bounds the
-- wait (on a timeout the transaction rolls back and the next migrate run retries the file).
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS runtime_subscriber_read ON event_log.event;
CREATE POLICY runtime_subscriber_read ON event_log.event
  FOR SELECT TO runtime_service
  USING (
    type IN (
      'message.received',
      'agent.message',
      'agent.reply',
      'task.failed',
      'task.cancelled',
      'approval.decided',
      'room.pause_resumed',
      'computer.control_changed',
      'agent.deleted',
      'computer.keep_awake_check_due',
      'task.cancel_requested',
      'computer.wake_fired',
      'computer.programs_restored',
      'question.answered',
      'work_item.transitioned',
      'thread.compact_requested'
    )
  );
