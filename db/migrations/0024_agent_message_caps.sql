-- Owning component: operational-store (agent message caps; additive, idempotent).
-- Runtime may also append agent.message.dropped (system trust, source agent-runtime) when a cap
-- refuses or drops a message. The existing two branches are unchanged.
DROP POLICY IF EXISTS runtime_insert_types ON event_log.event;
CREATE POLICY runtime_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO runtime_service
  WITH CHECK (
    (type LIKE 'task.%' AND trust = 'system')
    OR (type = 'agent.message' AND trust = 'untrusted' AND source LIKE 'agent:%')
    OR (type = 'agent.message.dropped' AND trust = 'system' AND source = 'agent-runtime')
  );

-- Cap counts: messages per sender task, messages per user per hour, tasks per conversation.
CREATE INDEX IF NOT EXISTS agent_message_sender_task_idx
  ON runtime.agent_message (sender_task_id);
CREATE INDEX IF NOT EXISTS agent_message_user_created_idx
  ON runtime.agent_message (user_id, created_at);
CREATE INDEX IF NOT EXISTS task_correlation_idx
  ON runtime.task (correlation_id) WHERE correlation_id IS NOT NULL;
