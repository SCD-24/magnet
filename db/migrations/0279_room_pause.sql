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
