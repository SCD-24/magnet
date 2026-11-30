-- Owning component: operational-store (adds the room.paused and room.wake_held event types of a
-- user-initiated room pause to event_log.event policies; additive, idempotent). Each policy is
-- re-created from its newest definition (0275) with every predicate kept and only the new types
-- added.
-- 1. room_wake_held_once_idx: one room.wake_held per (user, pauseId, sourceEventId, agentId), so a
--    replayed source event is recorded once through INSERT ... ON CONFLICT DO NOTHING.
-- 2. platform_api_room_events_insert_types: Platform API also appends room.paused (user trust,
--    source platform-api). The pause ends with room.pause_resumed (0063), unchanged: its
--    once-per-(user, threadId, correlationId) index covers a user pause, whose correlationId is
--    the room.paused event's id, also when it held no agent.
-- 3. runtime_insert_types: agent-runtime appends room.wake_held (system trust, source
--    agent-runtime).
-- 4. scheduler_subscriber_read: both types are platform-internal, so they join the NOT IN list
--    (keep it in step with EVENT_TYPES in packages/runtime-contracts/src/index.ts).
-- agent-runtime reads both types inside the user's tenant context, where tenant_isolation (0007)
-- already admits them; no subscriber selects them, so runtime_subscriber_read is unchanged.
-- Thread history returns both through the room.% arm of event_log.thread_event_ids (0276).
-- Locks: CREATE INDEX (not CONCURRENTLY: the migrator runs every file inside a transaction) takes
-- a SHARE lock and DROP POLICY / CREATE POLICY an ACCESS EXCLUSIVE lock on event_log.event until
-- this migration commits. The index holds only a type nothing could append before this file, so
-- its build is one scan; lock_timeout bounds the wait for a lock (on a timeout the transaction
-- rolls back and the next migrate run retries the file).
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

CREATE UNIQUE INDEX IF NOT EXISTS room_wake_held_once_idx
  ON event_log.event (user_id, (payload->>'pauseId'), (payload->>'sourceEventId'),
    (payload->>'agentId'))
  WHERE type = 'room.wake_held';

DROP POLICY IF EXISTS platform_api_room_events_insert_types ON event_log.event;
CREATE POLICY platform_api_room_events_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO platform_api_room_events
  WITH CHECK (
    type IN ('room.pause_resumed', 'task.feedback', 'room.lead_changed', 'task.cancel_requested',
             'question.answered', 'thread.compact_requested', 'room.paused')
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
    OR (type = 'room.wake_held' AND trust = 'system' AND source = 'agent-runtime')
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
        'thread.compacted',
        'room.paused',
        'room.wake_held'
      )
    )
  );
