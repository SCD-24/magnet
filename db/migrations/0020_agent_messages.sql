-- Owning component: operational-store (agent messaging; additive, idempotent).
-- text is stored here only, never in the event payload, so event_log notify never carries content.
CREATE TABLE IF NOT EXISTS runtime.agent_message (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  sender_agent_id public.ulid NOT NULL,
  recipient_agent_id public.ulid NOT NULL,
  thread_id public.ulid NOT NULL,
  correlation_id public.ulid NOT NULL,
  in_reply_to public.ulid,
  idempotency_key text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 128),
  hop int NOT NULL CHECK (hop >= 0),
  sender_task_id public.ulid NOT NULL,
  text text NOT NULL CHECK (octet_length(text) <= 16384),
  priority text NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'high')),
  event_id public.ulid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, sender_agent_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS agent_message_recipient_idx
  ON runtime.agent_message (user_id, recipient_agent_id, id DESC);
CREATE INDEX IF NOT EXISTS agent_message_correlation_idx
  ON runtime.agent_message (correlation_id);

ALTER TABLE runtime.agent_message OWNER TO runtime_owner;
ALTER TABLE runtime.agent_message ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.agent_message FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.agent_message;
CREATE POLICY tenant_isolation ON runtime.agent_message
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (
    user_id = current_setting('app.user_id', true)
    AND sender_agent_id IN (
      SELECT id FROM registry.agent WHERE owner_id = current_setting('app.user_id', true))
    AND recipient_agent_id IN (
      SELECT id FROM registry.agent WHERE owner_id = current_setting('app.user_id', true))
    AND sender_agent_id <> recipient_agent_id
  );

-- The WITH CHECK above reads registry.agent as the invoking role. Messages are immutable:
-- no UPDATE/DELETE grants. Readers never get the text column.
GRANT USAGE ON SCHEMA registry TO runtime_service;
GRANT SELECT (id, owner_id) ON registry.agent TO runtime_service;
GRANT SELECT, INSERT ON runtime.agent_message TO runtime_service;
GRANT SELECT (id, user_id, sender_agent_id, recipient_agent_id, thread_id, correlation_id,
              in_reply_to, idempotency_key, hop, sender_task_id, priority, event_id, created_at)
  ON runtime.agent_message TO platform_api_reader;

-- Runtime may emit task lifecycle events and untrusted agent.message events.
DROP POLICY IF EXISTS runtime_insert_types ON event_log.event;
CREATE POLICY runtime_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO runtime_service
  WITH CHECK (
    (type LIKE 'task.%' AND trust = 'system')
    OR (type = 'agent.message' AND trust = 'untrusted' AND source LIKE 'agent:%')
  );

-- Hop count and conversation root of a task started by an agent message.
ALTER TABLE runtime.task ADD COLUMN IF NOT EXISTS hop int NOT NULL DEFAULT 0 CHECK (hop >= 0);
ALTER TABLE runtime.task ADD COLUMN IF NOT EXISTS correlation_id public.ulid;
