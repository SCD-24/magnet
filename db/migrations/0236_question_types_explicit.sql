-- Owning component: event-log (schema event_log; question.* event indexes and thread history lookup; idempotent).
-- Follow-up of 0233 and 0234 (#964, from the review of #957): they matched the agent option
-- question events with `type LIKE 'question.%'`, so a later question.* type would enter the
-- thread history and the two indexes without anyone deciding so. This migration lists the three
-- types, question.asked, question.answered and question.expired, explicitly:
-- 1. event_user_question_thread_idx and event_user_question_id_idx are re-created with the
--    predicate `type IN (the three types)`. A partial index is not altered in place: each is
--    dropped and built again, in this transaction.
-- 2. event_log.thread_event_ids is re-created from its 0234 definition with every arm kept; only
--    the question arm's type test changes to the same IN list, verbatim, so the planner can prove
--    the re-created index usable. Owner, policy and EXECUTE grants are as in 0234.
-- question_answered_once_idx (0233) already names its one type and is untouched. Keep the list in
-- step with EVENT_TYPES in packages/runtime-contracts/src/index.ts and with 0235's lists.
-- Locks: DROP INDEX takes ACCESS EXCLUSIVE and CREATE INDEX (not CONCURRENTLY: the migrator runs
-- every file inside a transaction) a SHARE lock on event_log.event until this migration commits,
-- so appends and reads of that table wait for the two builds; both indexes hold only question.*
-- events, of which none can exist yet (no role may insert question.asked or question.expired,
-- and the one question.answered writer is the answer route), so the builds are near instant.
-- lock_timeout bounds only the wait for the lock; on a timeout the transaction rolls back and the
-- next migrate run retries the file.
-- Membership: as in 0232 and 0234, owning the function needs INHERIT and SET on
-- event_log_thread_lookup, so the migrator grants itself both here and revokes that grant at the
-- end; when this migration ends, the role's only membership is again the ADMIN-only grant.
SET LOCAL lock_timeout = '5s';

DROP INDEX IF EXISTS event_log.event_user_question_thread_idx;
DROP INDEX IF EXISTS event_log.event_user_question_id_idx;

CREATE INDEX event_user_question_thread_idx
  ON event_log.event (user_id, (payload->>'threadId'), id)
  WHERE type IN ('question.asked', 'question.answered', 'question.expired');
CREATE INDEX event_user_question_id_idx
  ON event_log.event (user_id, (payload->>'id'), id)
  WHERE type IN ('question.asked', 'question.answered', 'question.expired');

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
