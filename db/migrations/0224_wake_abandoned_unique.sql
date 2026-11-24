-- Owning component: operational-store (one agent_wake.event_abandoned note per abandoned event,
-- subscriber and agent, issue #812; idempotent, no RLS policy or grant change).
-- The runtime (services/agent-runtime/src/event-log-alerts.ts) records the note with
-- INSERT ... ON CONFLICT DO NOTHING against the partial unique index below, so two runtimes
-- racing on the same abandoned event cannot both insert (the earlier INSERT ... WHERE NOT EXISTS
-- could). The key is (tenant, eventId, subscriber, agent): `agent_id` is NULL for a note that is
-- not about one agent, so it is keyed on the '' value (NULLs would never conflict). The index
-- leads with the payload eventId expression, so it is also the index for lookups by abandoned
-- event id (no separate index on that expression is needed).
-- Earlier runtimes could record the same note more than once: keep the earliest row per key and
-- delete the rest. event_log.event is append-only (trigger from 0007) with FORCE ROW LEVEL
-- SECURITY, so, as in 0055, the delete trigger and FORCE are lifted only around this DELETE and
-- restored in this same transaction (one transaction per migration file).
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
