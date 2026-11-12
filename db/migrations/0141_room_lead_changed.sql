-- Owning component: operational-store (adds the room.lead_changed event type to two
-- event_log.event policies; additive, idempotent). Each policy is re-created from its newest
-- definition with every predicate kept and only the new type added.
-- 1. platform_api_room_events_insert_types (0124): Platform API also appends room.lead_changed
--    (user trust, source platform-api) when a room's lead leaves and the earliest-joined
--    remaining member becomes lead.
-- 2. scheduler_subscriber_read (0136): room.lead_changed is platform-internal, so it joins the
--    NOT IN list (keep it in step with EVENT_TYPES in packages/runtime-contracts/src/index.ts).

DROP POLICY IF EXISTS platform_api_room_events_insert_types ON event_log.event;
CREATE POLICY platform_api_room_events_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO platform_api_room_events
  WITH CHECK (
    type IN ('room.pause_resumed', 'task.feedback', 'room.lead_changed')
    AND trust = 'user' AND source = 'platform-api'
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
        'room.lead_changed',
        'agent_wake.event_abandoned',
        'tool.outcome',
        'task.feedback',
        'brain.lesson_served',
        'account.approved',
        'account.rejected'
      )
    )
  );
