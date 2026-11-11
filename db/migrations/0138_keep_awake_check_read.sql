-- Owning component: operational-store (adds one type to the runtime_subscriber_read allow-list; idempotent).
-- agent-runtime's keep-awake check subscriber selects computer.keep_awake_check_due across tenants
-- (services/agent-runtime/src/runtime.ts SUBSCRIBERS); the 0110 allow-list does not admit it, so the
-- subscriber would silently read nothing. This re-creates the policy with the 0110 types plus that one.
-- Reads inside a tenant context (withUserContext) still pass through tenant_isolation, unchanged.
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
      'computer.keep_awake_check_due'
    )
  );
