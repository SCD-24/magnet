-- Owning component: operational-store (agent messaging; additive, idempotent).
-- Index runtime.agent_message (event_id): platform-api fetchEvent joins agent_message on event_id
-- and no index covered that column (audit finding M2). Plain b-tree, not unique. No policy or grant change.
CREATE INDEX IF NOT EXISTS agent_message_event_id_idx
  ON runtime.agent_message (event_id);
