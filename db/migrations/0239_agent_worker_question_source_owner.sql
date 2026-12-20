SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS agent_worker_insert_types ON event_log.event;
CREATE POLICY agent_worker_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO agent_worker_writer
  WITH CHECK (
    type IN ('step.model_call', 'agent.reply', 'tool.outcome', 'tool.started', 'question.asked')
    AND trust = 'untrusted'
    AND source = 'agent-worker'
  );

GRANT SELECT (owner_agent_id) ON runtime.task TO agent_worker_writer;
