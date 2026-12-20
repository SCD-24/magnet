ALTER TABLE event_log.event DISABLE TRIGGER event_no_update_delete;
ALTER TABLE event_log.event NO FORCE ROW LEVEL SECURITY;
DELETE FROM event_log.event e
  USING (
    SELECT id, row_number() OVER (
      PARTITION BY (payload->>'eventId'), (payload->>'subscriber'), user_id,
                   coalesce(agent_id::text, '')
      ORDER BY occurred_at, id) AS rn
    FROM event_log.event
    WHERE type = 'agent_wake.event_abandoned'
  ) d
  WHERE e.id = d.id AND d.rn > 1;
ALTER TABLE event_log.event FORCE ROW LEVEL SECURITY;
ALTER TABLE event_log.event ENABLE TRIGGER event_no_update_delete;

CREATE UNIQUE INDEX IF NOT EXISTS agent_wake_abandoned_uq
  ON event_log.event ((payload->>'eventId'), (payload->>'subscriber'), user_id,
                      (coalesce(agent_id::text, '')))
  WHERE type = 'agent_wake.event_abandoned';
