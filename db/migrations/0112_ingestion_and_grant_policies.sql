-- Owning component: event-log and policy-engine (narrower insert policies; additive, idempotent).
-- 1. event_ingestion_writer may append only what event-ingestion writes: a message.received
-- event with trust user, no agent or task, from the web app (WEB_SOURCE) or a channel kind
-- (channelKindSchema). See services/event-ingestion/src/messages.ts INSERT_SQL. The migrator
-- holds event_ingestion_writer without INHERIT (0012), so this does not bind the migrator.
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

-- 2. The registry only inserts plain allow grants (first-party-grants.ts addGrants,
-- tool-grants.ts addToolGrants). Tool list as 0088; ALTER POLICY keeps the RESTRICTIVE kind.
ALTER POLICY registry_first_party_insert ON policy."grant"
  WITH CHECK (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms')
    OR policy.registry_tool_visible(tool_id, user_id))
    AND mode = 'allow' AND limits IS NULL);
