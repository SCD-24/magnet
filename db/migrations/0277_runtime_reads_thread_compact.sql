-- Owning component: operational-store (agent-runtime reads thread.compact_requested; additive,
-- idempotent).
-- agent-runtime's thread-compact subscriber reads the user's /compact requests (0275) across
-- tenants, as the other runtime subscribers read their types.
-- 1. runtime_subscriber_read: re-created from its newest definition (0262) with every type kept
--    and thread.compact_requested added. Keep it in step with the runtime subscribers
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
