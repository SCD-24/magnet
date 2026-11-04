-- Owning component: operational-store (chat attachments: agents read by reference; additive,
-- idempotent).
-- The runtime reads an attachment only when its reference is on a human message this agent was
-- woken by, in the thread of the human message that started the task's chain, and it may not change
-- anything under uploads/.
--
-- A task's own source event is the message for a task the message woke. A task woken by a room
-- @mention has an agent.reply as its source event, and its correlation_id carries the id of the
-- message.received event that started the room conversation (agent-runtime subscriber.ts,
-- room-reply-subscriber.ts). Any other task of that conversation carries the same id; a task whose
-- chain no human message started finds no message.received here, so it gets no row. From that
-- message's thread, the references allowed are those on any human message in the thread that is the
-- source_event_id or correlation_id of a task owned by this agent, so a later turn can open a file
-- again while a file addressed only to another agent, in another thread or from another tenant stays
-- refused. runtime.task has no thread column, so the thread comes from the event payload.
-- The lookup is bounded: the partial index below holds only human messages with attachments, in
-- thread order, and only the newest 200 that this agent was woken by count.
-- A SECURITY DEFINER function hands out only the attachments, so computer_service gets no read of
-- event payloads or tasks. Rows stay filtered by the tables' own tenant_isolation policies on
-- app.user_id.
GRANT USAGE ON SCHEMA runtime TO computer_owner;
GRANT USAGE ON SCHEMA event_log TO computer_owner;
GRANT SELECT (id, user_id, owner_agent_id, source_event_id, correlation_id)
  ON runtime.task TO computer_owner;
GRANT SELECT (id, user_id, type, trust, payload) ON event_log.event TO computer_owner;

CREATE INDEX IF NOT EXISTS event_thread_attachments_idx
  ON event_log.event (user_id, (payload ->> 'threadId'), id DESC)
  WHERE type = 'message.received' AND trust = 'user' AND payload ? 'attachments';

CREATE OR REPLACE FUNCTION computer.task_source_attachments(p_task_id text, p_agent_id text)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  WITH chain AS (
    SELECT e.user_id, e.payload ->> 'threadId' AS thread_id
    FROM runtime.task t
    JOIN event_log.event e
      ON e.user_id = t.user_id AND (e.id = t.source_event_id OR e.id = t.correlation_id)
    WHERE t.id = p_task_id
      AND t.owner_agent_id = p_agent_id
      AND e.type = 'message.received'
      AND e.trust = 'user'
    ORDER BY e.id = t.source_event_id DESC
    LIMIT 1
  ), woken_by AS (
    SELECT m.payload -> 'attachments' AS attachments
    FROM chain c
    JOIN event_log.event m
      ON m.user_id = c.user_id AND m.payload ->> 'threadId' = c.thread_id
    WHERE m.type = 'message.received'
      AND m.trust = 'user'
      AND m.payload ? 'attachments'
      AND (
        EXISTS (
          SELECT 1 FROM runtime.task o
          WHERE o.source_event_id = m.id AND o.owner_agent_id = p_agent_id AND o.user_id = m.user_id
        )
        OR EXISTS (
          SELECT 1 FROM runtime.task o
          WHERE o.correlation_id = m.id AND o.owner_agent_id = p_agent_id AND o.user_id = m.user_id
        )
      )
    ORDER BY m.id DESC
    LIMIT 200
  )
  SELECT jsonb_agg(ref)
  FROM woken_by w,
    jsonb_array_elements(
      CASE WHEN jsonb_typeof(w.attachments) = 'array' THEN w.attachments ELSE '[]'::jsonb END
    ) AS ref
$$;
ALTER FUNCTION computer.task_source_attachments(text, text) OWNER TO computer_owner;
REVOKE ALL ON FUNCTION computer.task_source_attachments(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.task_source_attachments(text, text) TO computer_service;

-- uploads/ belongs to the user: computer_service acts for agents, so it may read these rows but
-- not write them, whatever path a call takes. platform_api_files (the user's own upload and delete)
-- is not bound by these policies.
DROP POLICY IF EXISTS computer_service_uploads_no_insert ON computer.shared_file;
CREATE POLICY computer_service_uploads_no_insert ON computer.shared_file
  AS RESTRICTIVE FOR INSERT TO computer_service
  WITH CHECK (NOT starts_with(path, 'uploads/'));

DROP POLICY IF EXISTS computer_service_uploads_no_update ON computer.shared_file;
CREATE POLICY computer_service_uploads_no_update ON computer.shared_file
  AS RESTRICTIVE FOR UPDATE TO computer_service
  USING (NOT starts_with(path, 'uploads/'))
  WITH CHECK (NOT starts_with(path, 'uploads/'));

DROP POLICY IF EXISTS computer_service_uploads_no_delete ON computer.shared_file;
CREATE POLICY computer_service_uploads_no_delete ON computer.shared_file
  AS RESTRICTIVE FOR DELETE TO computer_service
  USING (NOT starts_with(path, 'uploads/'));
