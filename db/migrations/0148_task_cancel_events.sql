-- Owning component: operational-store (adds the task.cancel_requested and task.cancelled event
-- types to four event_log.event policies; additive, idempotent). Each policy is re-created from its
-- newest definition with every predicate kept and only the new types added (rule 2 excludes one).
-- 1. platform_api_room_events_insert_types (0141): Platform API also appends task.cancel_requested
--    (user trust, source platform-api), the user's request to stop some of their tasks.
-- 2. runtime_insert_types (0124): its task.% branch already admits task.cancelled (system trust),
--    which the task workflow appends when it ends a cancelled task. That branch would also admit
--    task.cancel_requested, so it now excludes it: only Platform API records the user's request.
-- 3. runtime_subscriber_read (0138): agent-runtime's cancel subscriber reads task.cancel_requested
--    across tenants. Reads inside a tenant context still pass through tenant_isolation, unchanged.
-- 4. scheduler_subscriber_read (0144): both types are platform-internal, so they join the NOT IN
--    list (keep it in step with EVENT_TYPES in packages/runtime-contracts/src/index.ts).

DROP POLICY IF EXISTS platform_api_room_events_insert_types ON event_log.event;
CREATE POLICY platform_api_room_events_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO platform_api_room_events
  WITH CHECK (
    type IN ('room.pause_resumed', 'task.feedback', 'room.lead_changed', 'task.cancel_requested')
    AND trust = 'user' AND source = 'platform-api'
  );

DROP POLICY IF EXISTS runtime_insert_types ON event_log.event;
CREATE POLICY runtime_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO runtime_service
  WITH CHECK (
    (type LIKE 'task.%' AND type NOT IN ('task.feedback', 'task.cancel_requested')
     AND trust = 'system')
    OR (type = 'agent.message' AND trust = 'untrusted' AND source LIKE 'agent:%')
    OR (type = 'agent.message.dropped' AND trust = 'system' AND source = 'agent-runtime')
    OR (type IN ('room.wake_capped', 'room.mention_ignored', 'room.no_target',
                 'agent_wake.event_abandoned')
        AND trust = 'system' AND source = 'agent-runtime')
  );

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
      'task.cancel_requested'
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
        'task.cancelled',
        'task.cancel_requested',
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
        'room.lead_changed',
        'agent_wake.event_abandoned',
        'tool.outcome',
        'tool.started',
        'task.feedback',
        'brain.lesson_served',
        'account.approved',
        'account.rejected'
      )
    )
  );
