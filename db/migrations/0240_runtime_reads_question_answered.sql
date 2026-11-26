-- Owning component: operational-store (event_log policy; re-created, idempotent).
-- agent-runtime resumes a task that waits on an option question when the user answers it (#971,
-- slice 1 of #958): its question-answered subscriber reads question.answered across tenants, so
-- that type joins runtime_subscriber_read. Without it the read silently finds nothing (see 0138).
-- #967 and #968 left the grant out on purpose: the drift test
-- (services/agent-runtime/src/subscriber-read-types.db.test.ts) fails on an admitted type that no
-- subscriber selects, so the grant comes with the subscriber.
-- runtime_subscriber_read is re-created from its newest definition (0160) with every type kept and
-- only question.answered added. question.asked and question.expired stay unreadable for the role;
-- reads inside a tenant context still pass through tenant_isolation, unchanged.
-- Locks: DROP POLICY / CREATE POLICY take an ACCESS EXCLUSIVE lock on event_log.event until this
-- migration commits; nothing else here touches it, so it is short, and lock_timeout bounds the
-- wait (on a timeout the transaction rolls back and the next migrate run retries the file).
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
      'question.answered'
    )
  );
