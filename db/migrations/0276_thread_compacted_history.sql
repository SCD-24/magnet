SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS event_user_thread_compacted_idx
  ON event_log.event (user_id, (payload->>'threadId'), id)
  WHERE type = 'thread.compacted';

GRANT event_log_thread_lookup TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;
GRANT CREATE ON SCHEMA event_log TO event_log_thread_lookup;

DROP FUNCTION IF EXISTS event_log.thread_event_ids(text, text, integer);
CREATE FUNCTION event_log.thread_event_ids(p_thread_id text, p_before text, p_limit integer)
RETURNS TABLE (id text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, event_log
SET enable_sort = off
SET enable_incremental_sort = off
AS $$
  SELECT u.id FROM (
    (SELECT e.id FROM event_log.event e
      WHERE e.user_id = NULLIF(current_setting('app.user_id', true), '')
        AND e.payload->>'threadId' = p_thread_id
        AND e.id < COALESCE(p_before, 'ZZZZZZZZZZZZZZZZZZZZZZZZZZ')
        AND (e.type IN ('message.received', 'agent.reply', 'agent.message',
               'agent.message.dropped', 'brain.lesson_served', 'agent_wake.event_abandoned')
             OR e.type LIKE 'task.%')
      ORDER BY e.user_id DESC, e.payload->>'threadId' DESC, e.id DESC
      LIMIT LEAST(GREATEST(p_limit, 0), 500))
    UNION
    (SELECT e.id FROM event_log.event e
      WHERE e.user_id = NULLIF(current_setting('app.user_id', true), '')
        AND e.type IN ('question.asked', 'question.answered', 'question.expired')
        AND e.payload->>'threadId' = p_thread_id
        AND e.id < COALESCE(p_before, 'ZZZZZZZZZZZZZZZZZZZZZZZZZZ')
      ORDER BY e.user_id DESC, e.payload->>'threadId' DESC, e.id DESC
      LIMIT LEAST(GREATEST(p_limit, 0), 500))
    UNION
    (SELECT e.id FROM event_log.event e
      WHERE e.user_id = NULLIF(current_setting('app.user_id', true), '')
        AND e.type = 'thread.compacted'
        AND e.payload->>'threadId' = p_thread_id
        AND e.id < COALESCE(p_before, 'ZZZZZZZZZZZZZZZZZZZZZZZZZZ')
      ORDER BY e.user_id DESC, e.payload->>'threadId' DESC, e.id DESC
      LIMIT LEAST(GREATEST(p_limit, 0), 500))
    UNION
    (SELECT e.id FROM event_log.event e
      WHERE e.user_id = NULLIF(current_setting('app.user_id', true), '')
        AND e.type = 'agent.message' AND e.payload->>'senderThreadId' = p_thread_id
        AND e.id < COALESCE(p_before, 'ZZZZZZZZZZZZZZZZZZZZZZZZZZ')
      ORDER BY e.user_id DESC, e.payload->>'senderThreadId' DESC, e.id DESC
      LIMIT LEAST(GREATEST(p_limit, 0), 500))
    UNION
    (SELECT e.id FROM event_log.event e
      WHERE e.user_id = NULLIF(current_setting('app.user_id', true), '')
        AND e.type LIKE 'room.%' AND e.payload->>'roomId' = p_thread_id
        AND e.id < COALESCE(p_before, 'ZZZZZZZZZZZZZZZZZZZZZZZZZZ')
      ORDER BY e.user_id DESC, e.payload->>'roomId' DESC, e.id DESC
      LIMIT LEAST(GREATEST(p_limit, 0), 500))
    UNION
    (SELECT e.id FROM event_log.event e
      WHERE e.user_id = NULLIF(current_setting('app.user_id', true), '')
        AND e.type LIKE 'room.%' AND e.payload->>'room_id' = p_thread_id
        AND e.id < COALESCE(p_before, 'ZZZZZZZZZZZZZZZZZZZZZZZZZZ')
      ORDER BY e.user_id DESC, e.payload->>'room_id' DESC, e.id DESC
      LIMIT LEAST(GREATEST(p_limit, 0), 500))
    UNION
    (SELECT b.id FROM (
        SELECT DISTINCT s.task_id FROM (
          SELECT t.task_id FROM event_log.event t
           WHERE t.user_id = NULLIF(current_setting('app.user_id', true), '')
             AND t.type = 'task.created' AND t.payload->>'threadId' = p_thread_id
           ORDER BY t.user_id, t.payload->>'threadId', t.id) s) k
      CROSS JOIN LATERAL (
        SELECT e.id FROM event_log.event e
         WHERE e.user_id = NULLIF(current_setting('app.user_id', true), '')
           AND e.type = 'policy.decision'
           AND e.payload->>'outcome' = 'block' AND e.payload->>'stage' = 'judge'
           AND e.task_id = k.task_id
           AND e.id < COALESCE(p_before, 'ZZZZZZZZZZZZZZZZZZZZZZZZZZ')
         ORDER BY e.user_id DESC, e.task_id DESC, e.id DESC
         LIMIT LEAST(GREATEST(p_limit, 0), 500)) b
      ORDER BY b.id DESC LIMIT LEAST(GREATEST(p_limit, 0), 500))
  ) u
  ORDER BY u.id DESC
  LIMIT LEAST(GREATEST(p_limit, 0), 500)
$$;
ALTER FUNCTION event_log.thread_event_ids(text, text, integer) OWNER TO event_log_thread_lookup;
REVOKE EXECUTE ON FUNCTION event_log.thread_event_ids(text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION event_log.thread_event_ids(text, text, integer) TO platform_api_reader;

REVOKE CREATE ON SCHEMA event_log FROM event_log_thread_lookup;
REVOKE event_log_thread_lookup FROM CURRENT_USER;
