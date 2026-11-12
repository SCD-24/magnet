-- Owning component: operational-store (adds the tool.started event type to two event_log.event
-- policies; additive, idempotent). Each policy is re-created from its newest definition with every
-- predicate kept and only the new type added.
-- 1. agent_worker_insert_types (0113): Agent Worker appends tool.started (untrusted) just before
--    each tool call it proposes, carrying the request id its tool.outcome will carry.
-- 2. scheduler_subscriber_read (0141): tool.started is platform-internal, so it joins the NOT IN
--    list (keep it in step with EVENT_TYPES in packages/runtime-contracts/src/index.ts).

DROP POLICY IF EXISTS agent_worker_insert_types ON event_log.event;
CREATE POLICY agent_worker_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO agent_worker_writer
  WITH CHECK (
    type IN ('step.model_call', 'agent.reply', 'tool.outcome', 'tool.started')
    AND trust = 'untrusted'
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
        'tool.started',
        'task.feedback',
        'brain.lesson_served',
        'account.approved',
        'account.rejected'
      )
    )
  );
