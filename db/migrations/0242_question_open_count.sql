CREATE OR REPLACE FUNCTION event_log.task_open_question_count(p_task_id text, p_question_id text)
RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, event_log, public
AS $$
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM event_log.event own
      WHERE own.user_id = current_setting('app.user_id', true)
        AND own.type = 'question.asked'
        AND own.payload->>'id' = p_question_id
    ) THEN 0
    ELSE (
      SELECT count(*)::integer
      FROM event_log.event q
      WHERE q.user_id = current_setting('app.user_id', true)
        AND q.task_id = p_task_id
        AND q.type = 'question.asked'
        AND q.payload->>'id' IS DISTINCT FROM p_question_id
        AND (q.payload->>'expiresAt')::timestamptz > now()
        AND NOT EXISTS (
          SELECT 1 FROM event_log.event r
          WHERE r.user_id = q.user_id
            AND r.type LIKE 'question.%'
            AND r.type IN ('question.answered', 'question.expired')
            AND r.payload->>'id' = q.payload->>'id'
        )
    )
  END
$$;
ALTER FUNCTION event_log.task_open_question_count(text, text) OWNER TO event_log_owner;
REVOKE ALL ON FUNCTION event_log.task_open_question_count(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION event_log.task_open_question_count(text, text) TO agent_worker_writer;

CREATE OR REPLACE FUNCTION event_log.question_expires_at(p_question_id text)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, event_log, public
AS $$
  SELECT e.payload->>'expiresAt'
  FROM event_log.event e
  WHERE e.user_id = current_setting('app.user_id', true)
    AND e.type = 'question.asked'
    AND e.payload->>'id' = p_question_id
  LIMIT 1
$$;
ALTER FUNCTION event_log.question_expires_at(text) OWNER TO event_log_owner;
REVOKE ALL ON FUNCTION event_log.question_expires_at(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION event_log.question_expires_at(text) TO agent_worker_writer;
