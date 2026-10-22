-- Owning component: operational-store (one pause notice per handoff chain, issue #392; idempotent).
-- The runtime records a hop_limit / wake_limit pause as an 'agent.message.dropped' event and
-- inserts it with INSERT ... ON CONFLICT DO NOTHING against the partial unique index below: one
-- pause row per chain, triggering message AND recipient (retries of one reply -> one row; a
-- different reply at the limit -> its own row with its own heldAgentIds; no messageId or
-- recipientAgentId -> keyed on the '' value). Hop-limit rows are one per reply, so the recipient
-- part does not change them; a reply that mentions several agents past the wake cap records one
-- wake_limit row per held agent (the wake cap is checked per wake, after the Guard, so nothing at
-- reply level knows the full set). Earlier runtimes could record the same pause more than once:
-- keep the earliest row per (thread, correlation, reason, message, recipient) and delete the
-- rest. Drops
-- with any other reason (fanout_limit, ...) or without a correlationId are not touched.
-- event_log.event is append-only (trigger from 0007) with FORCE ROW LEVEL SECURITY, so, as in
-- 0050/0054, the delete trigger and FORCE are lifted only around this DELETE and restored in this
-- same transaction (one transaction per migration file). No RLS policy or grant change.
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
