ALTER TABLE event_log.event DISABLE TRIGGER event_no_update_delete;
ALTER TABLE event_log.event NO FORCE ROW LEVEL SECURITY;
DELETE FROM event_log.event e
  USING (
    SELECT id, row_number() OVER (
      PARTITION BY coalesce(payload->>'threadId', ''), payload->>'correlationId', payload->>'reason',
                   coalesce(payload->>'messageId', ''), coalesce(payload->>'recipientAgentId', '')
      ORDER BY occurred_at, id) AS rn
    FROM event_log.event
    WHERE type = 'agent.message.dropped'
      AND payload->>'reason' IN ('hop_limit', 'wake_limit')
      AND payload->>'correlationId' IS NOT NULL
  ) d
  WHERE e.id = d.id AND d.rn > 1;
ALTER TABLE event_log.event FORCE ROW LEVEL SECURITY;
ALTER TABLE event_log.event ENABLE TRIGGER event_no_update_delete;

CREATE UNIQUE INDEX IF NOT EXISTS agent_message_pause_uq
  ON event_log.event ((coalesce(payload->>'threadId', '')), (payload->>'correlationId'), (payload->>'reason'),
     (coalesce(payload->>'messageId', '')), (coalesce(payload->>'recipientAgentId', '')))
  WHERE type = 'agent.message.dropped'
    AND payload->>'reason' IN ('hop_limit', 'wake_limit')
    AND payload->>'correlationId' IS NOT NULL;
