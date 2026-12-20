SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS task_work_item_owner_idx
  ON runtime.task (owner_agent_id, id) WHERE work_item_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS work_item_notice_key_idx
  ON event_log.event (user_id, ((payload->'notice')->>'noticeKey'), id)
  WHERE type = 'agent.reply' AND payload->>'via' = 'work_item_notice';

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
  );
