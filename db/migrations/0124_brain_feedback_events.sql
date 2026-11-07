-- Owning component: operational-store (adds the task.feedback and brain.lesson_served event types
-- to five event_log.event policies; additive, idempotent). Each policy is re-created from its
-- newest definition with every predicate kept and only the new types added (rule 5 excludes one).
-- 1. platform_api_room_events_insert_types (0063): Platform API also appends task.feedback (user
--    trust, source platform-api), the user's thumbs up or down on a task. The partial unique index
--    keeps at most one task.feedback event per task, so a double click or race inserts once
--    through INSERT ... ON CONFLICT DO NOTHING.
-- 2. brain_writer gets INSERT on event_log.event for brain.lesson_served (system trust, source
--    memory-engine), narrowed by a RESTRICTIVE policy. The policy binds every role that inherits
--    brain_writer: only magnet_memory_engine does (the migrator's grant is INHERIT FALSE, 0115),
--    and it has no other event_log INSERT, so nothing else is narrowed or widened. brain_writer
--    has no SELECT on event_log.event, so inserts must not use RETURNING.
-- 3. brain_reader_event_types (0115): memory_engine_reader also reads task.feedback, the signal
--    the brain learns from. brain.lesson_served stays unreadable to it.
-- 4. scheduler_subscriber_read (0113): both types are platform-internal, so they join the NOT IN
--    list (keep it in step with EVENT_TYPES in packages/runtime-contracts/src/index.ts).
-- 5. runtime_insert_types (0065): its task.% branch would admit task.feedback from the runtime,
--    so that branch now excludes it. Only Platform API records the user's feedback.

CREATE UNIQUE INDEX IF NOT EXISTS task_feedback_once_idx
  ON event_log.event ((payload->>'taskId'))
  WHERE type = 'task.feedback';

DROP POLICY IF EXISTS platform_api_room_events_insert_types ON event_log.event;
CREATE POLICY platform_api_room_events_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO platform_api_room_events
  WITH CHECK (
    type IN ('room.pause_resumed', 'task.feedback') AND trust = 'user' AND source = 'platform-api'
  );

GRANT USAGE ON SCHEMA event_log TO brain_writer;
GRANT INSERT ON event_log.event TO brain_writer;
DROP POLICY IF EXISTS brain_writer_insert_types ON event_log.event;
CREATE POLICY brain_writer_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO brain_writer
  WITH CHECK (type = 'brain.lesson_served' AND trust = 'system' AND source = 'memory-engine');

DROP POLICY IF EXISTS brain_reader_event_types ON event_log.event;
CREATE POLICY brain_reader_event_types ON event_log.event
  AS RESTRICTIVE FOR SELECT TO memory_engine_reader
  USING (
    type IN (
      'tool.outcome',
      'task.completed',
      'task.failed',
      'approval.decided',
      'computer.control_changed',
      'task.feedback'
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
        'agent_wake.event_abandoned',
        'tool.outcome',
        'task.feedback',
        'brain.lesson_served'
      )
    )
  );

DROP POLICY IF EXISTS runtime_insert_types ON event_log.event;
CREATE POLICY runtime_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO runtime_service
  WITH CHECK (
    (type LIKE 'task.%' AND type <> 'task.feedback' AND trust = 'system')
    OR (type = 'agent.message' AND trust = 'untrusted' AND source LIKE 'agent:%')
    OR (type = 'agent.message.dropped' AND trust = 'system' AND source = 'agent-runtime')
    OR (type IN ('room.wake_capped', 'room.mention_ignored', 'room.no_target',
                 'agent_wake.event_abandoned')
        AND trust = 'system' AND source = 'agent-runtime')
  );
