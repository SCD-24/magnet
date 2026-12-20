CREATE INDEX IF NOT EXISTS agent_message_event_id_idx
  ON runtime.agent_message (event_id);
