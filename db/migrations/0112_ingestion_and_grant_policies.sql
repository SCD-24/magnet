DROP POLICY IF EXISTS ingestion_insert_types ON event_log.event;
CREATE POLICY ingestion_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO event_ingestion_writer
  WITH CHECK (
    type = 'message.received'
    AND trust = 'user'
    AND source IN ('web-app', 'slack', 'teams', 'email', 'sms')
    AND agent_id IS NULL
    AND task_id IS NULL
  );

ALTER POLICY registry_first_party_insert ON policy."grant"
  WITH CHECK (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms')
    OR policy.registry_tool_visible(tool_id, user_id))
    AND mode = 'allow' AND limits IS NULL);
