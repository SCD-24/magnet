-- Owning component: operational-store (room turn-taking events; additive, idempotent).
-- Runtime may also append room.wake_capped (a room message addressed more members than the wake
-- cap) and room.mention_ignored (a mention of a non-member), system trust, source agent-runtime.
-- The existing branches are unchanged.
DROP POLICY IF EXISTS runtime_insert_types ON event_log.event;
CREATE POLICY runtime_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO runtime_service
  WITH CHECK (
    (type LIKE 'task.%' AND trust = 'system')
    OR (type = 'agent.message' AND trust = 'untrusted' AND source LIKE 'agent:%')
    OR (type = 'agent.message.dropped' AND trust = 'system' AND source = 'agent-runtime')
    OR (type IN ('room.wake_capped', 'room.mention_ignored')
        AND trust = 'system' AND source = 'agent-runtime')
  );
