-- Owning component: operational-store/event-log (schema event_log; two SECURITY DEFINER
-- functions, a count and an expiry lookup; additive, idempotent). Agent option questions (#972), from the security review of #968:
-- a looping or prompt-injected agent must not post unlimited question.asked events in the user's
-- thread, so askQuestion (services/agent-worker/src/questions/ask.ts) refuses a new question while
-- the same task already has an open one.
-- event_log.task_open_question_count(task, question): the task's open questions other than
-- p_question_id, in the caller's tenant. Open = a question.asked event of the task whose expiresAt
-- is in the future and with no question.answered or question.expired event of the same question id
-- and user. A retry of the same question (its id already asked) counts 0, so askQuestion stays
-- idempotent: the retry's insert is a no-op and it answers duplicate:true.
-- agent_worker_writer may read only step.model_call rows (0045, agent_worker_select_types), so the
-- count is SECURITY DEFINER as event_log_owner and returns a number, no rows, like
-- event_log.room_post_count (0088). event_log.event has FORCE ROW LEVEL SECURITY: as the owner it
-- sees only the rows the permissive tenant_isolation policy (0007) admits, i.e. user_id =
-- app.user_id, and the function filters on the same setting itself (nothing when it is unset).
-- Indexes: no new one. The asked rows are found through event_task_id_idx (0013) or
-- question_asked_once_idx (0237); the answered/expired probe repeats the type test of
-- event_user_question_id_idx (0233) verbatim (type LIKE 'question.%') so the planner can use it.
-- askQuestion calls it under the task-end advisory lock, so two asks of one task serialise.
-- event_log.question_expires_at(question): the expiresAt (ISO text) of the caller's question.asked
-- event with that id, null when there is none. askQuestion calls it on a retry of an already asked
-- question (duplicate:true) so the ask_user tool suspends the step with the ORIGINAL expiry, which
-- agent_worker_writer cannot read itself. Same owner, search_path, tenant filter and grants as the
-- count; it reads one text value of the caller's own row and finds it through question_asked_once_idx
-- (user_id, payload->>'id') WHERE type = 'question.asked' (0237).
-- Locks: CREATE FUNCTION, ALTER FUNCTION and the grants lock only the function's catalog rows;
-- event_log.event is not locked.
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
-- USAGE on schema event_log was granted to agent_worker_writer by 0012.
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
