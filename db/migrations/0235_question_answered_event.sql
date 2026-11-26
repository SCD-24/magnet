-- Owning component: operational-store (adds question.answered to platform_api_room_events and
-- the three question.* types to the scheduler's hidden list; additive, idempotent). Each policy
-- is re-created from its newest definition (0148) with every predicate kept and only the new types
-- added (#955).
-- 1. platform_api_room_events_insert_types (0148): Platform API also appends question.answered
--    (user trust, source platform-api), the user's answer to an agent's option question
--    (POST /v1/questions/:id/answer). One per question: question_answered_once_idx (0233).
--    question.asked and question.expired have no writer yet: no role may insert them until the
--    agent-side change adds one, so a client can never fake a question.
-- 2. scheduler_subscriber_read (0148): the three question.* types are platform-internal, so they
--    join the NOT IN list (keep it in step with EVENT_TYPES in packages/runtime-contracts/src/index.ts).
-- runtime_service does not read question.* yet: resuming a task on the answer is a follow-up that
-- adds that read to runtime_subscriber_read.
-- Locks: DROP POLICY / CREATE POLICY take an ACCESS EXCLUSIVE lock on event_log.event until this
-- migration commits; nothing else here touches it, so it is short, and lock_timeout bounds the
-- wait (on a timeout the transaction rolls back and the next migrate run retries the file).
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS platform_api_room_events_insert_types ON event_log.event;
CREATE POLICY platform_api_room_events_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO platform_api_room_events
  WITH CHECK (
    type IN ('room.pause_resumed', 'task.feedback', 'room.lead_changed', 'task.cancel_requested',
             'question.answered')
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
        'question.expired'
      )
    )
  );
