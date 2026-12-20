ALTER TABLE runtime.agent_message ADD COLUMN IF NOT EXISTS room_id public.ulid;

ALTER TABLE runtime.agent_message DROP CONSTRAINT IF EXISTS agent_message_room_thread;
ALTER TABLE runtime.agent_message ADD CONSTRAINT agent_message_room_thread
  CHECK (room_id IS NULL OR room_id = thread_id);

CREATE INDEX IF NOT EXISTS agent_message_room_idx
  ON runtime.agent_message (room_id) WHERE room_id IS NOT NULL;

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
    AND (
      room_id IS NULL
      OR (
        EXISTS (
          SELECT 1 FROM runtime.room_member m
          WHERE m.room_id = agent_message.room_id
            AND m.user_id = agent_message.user_id
            AND m.agent_id = agent_message.sender_agent_id)
        AND EXISTS (
          SELECT 1 FROM runtime.room_member m
          WHERE m.room_id = agent_message.room_id
            AND m.user_id = agent_message.user_id
            AND m.agent_id = agent_message.recipient_agent_id)
      )
    )
  );

GRANT SELECT (room_id) ON runtime.agent_message TO platform_api_reader;
