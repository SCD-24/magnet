-- Owning component: operational-store (adds the thread.compact_requested and thread.compacted event
-- types to event_log.event policies; additive, idempotent). Each policy is re-created from its
-- newest definition with every predicate kept and only the new types added.
-- 1. platform_api_room_events_insert_types (newest definition: 0235): Platform API also appends
--    thread.compact_requested (user trust, source platform-api), the user's /compact request.
-- 2. runtime_insert_types (newest definition: 0265): agent-runtime appends thread.compacted
--    (system trust, source agent-runtime) when it has written a thread's summary. Every other
--    branch is copied unchanged.
-- 3. scheduler_subscriber_read (newest definition: 0262): both types are platform-internal, so
--    they join the NOT IN list (keep it in step with EVENT_TYPES in
--    packages/runtime-contracts/src/index.ts).
-- Thread history reads both types inside the user's tenant context, where tenant_isolation
-- (0007) already admits them for platform_api_reader and runtime_service; no read policy changes.
-- Locks: DROP POLICY / CREATE POLICY take an ACCESS EXCLUSIVE lock on event_log.event until this
-- migration commits; nothing else here touches it, so it is short, and lock_timeout bounds the
-- wait (on a timeout the transaction rolls back and the next migrate run retries the file).
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS platform_api_room_events_insert_types ON event_log.event;
CREATE POLICY platform_api_room_events_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO platform_api_room_events
  WITH CHECK (
    type IN ('room.pause_resumed', 'task.feedback', 'room.lead_changed', 'task.cancel_requested',
             'question.answered', 'thread.compact_requested')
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
    OR (type = 'step.model_call' AND trust = 'untrusted')
    OR (type = 'question.expired' AND trust = 'system' AND source = 'agent-runtime')
    OR (type = 'agent.reply' AND trust = 'system' AND source = 'agent-runtime'
        AND payload->>'via' = 'work_item_notice')
    OR (type = 'thread.compacted' AND trust = 'system' AND source = 'agent-runtime')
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
        'account.rejected',
        'question.asked',
        'question.answered',
        'question.expired',
        'work_item.transitioned',
        'thread.compact_requested',
        'thread.compacted'
      )
    )
  );
