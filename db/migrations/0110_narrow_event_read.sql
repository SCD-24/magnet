-- Owning component: operational-store (narrows two cross-tenant event reads; idempotent).
-- runtime_subscriber_read (0012) and scheduler_subscriber_read (0016) were USING (true): either
-- role could read every tenant's events of every type with no tenant context. Each now admits,
-- across tenants, only the types its subscribers drain. Reads inside a tenant context
-- (withUserContext) still pass through tenant_isolation, a separate permissive policy, unchanged.
-- 1. runtime_subscriber_read: an explicit allow-list of the types the agent-runtime subscribers
--    select (services/agent-runtime/src/runtime.ts SUBSCRIBERS): message.received, agent.message,
--    agent.reply and task.failed, approval.decided and room.pause_resumed, computer.control_changed,
--    agent.deleted. Its other event reads all run inside withUserContext.
-- 2. scheduler_subscriber_read: user event triggers match any type string (triggers.ts eventFilter
--    is z.string), so an allow-list cannot be enumerated. The rule mirrors the code instead:
--    trigger.fired, which the start sweep reads across tenants (fire.ts SELECT_USERS), plus every
--    type that is not platform-internal, where internal is INTERNAL_EVENT_TYPES, the values of
--    EVENT_TYPES in packages/runtime-contracts/src/index.ts, and no policy.* type.
--    Keep the NOT IN list in step with EVENT_TYPES.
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
      'agent.deleted'
    )
  );

DROP POLICY IF EXISTS scheduler_subscriber_read ON event_log.event;
CREATE POLICY scheduler_subscriber_read ON event_log.event
  FOR SELECT TO scheduler_service
  USING (
    type = 'trigger.fired'
    OR (
      type NOT LIKE 'policy.%'
      AND type NOT IN (
        'message.received',
        'task.created',
        'task.completed',
        'task.failed',
        'step.model_call',
        'agent.reply',
        'approval.requested',
        'approval.decided',
        'trigger.fired',
        'routine.run.skipped',
        'agent.message',
        'agent.message.dropped',
        'room.wake_capped',
        'room.mention_ignored',
        'room.no_target',
        'room.pause_resumed',
        'agent_wake.event_abandoned'
      )
    )
  );
