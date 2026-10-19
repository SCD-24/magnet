-- Owning component: operational-store (room turn-taking events; additive, idempotent).
-- Runtime may also append room.no_target (a room message that woke nobody: no mention, no lead
-- and no members), system trust, source agent-runtime. The existing branches are unchanged.
DROP POLICY IF EXISTS runtime_insert_types ON event_log.event;
CREATE POLICY runtime_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO runtime_service
  WITH CHECK (
    (type LIKE 'task.%' AND trust = 'system')
    OR (type = 'agent.message' AND trust = 'untrusted' AND source LIKE 'agent:%')
    OR (type = 'agent.message.dropped' AND trust = 'system' AND source = 'agent-runtime')
    OR (type IN ('room.wake_capped', 'room.mention_ignored', 'room.no_target')
        AND trust = 'system' AND source = 'agent-runtime')
  );
