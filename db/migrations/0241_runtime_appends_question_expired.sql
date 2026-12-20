SET LOCAL lock_timeout = '5s';

CREATE UNIQUE INDEX IF NOT EXISTS question_expired_once_idx
  ON event_log.event (user_id, (payload->>'id'))
  WHERE type = 'question.expired';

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
  );
