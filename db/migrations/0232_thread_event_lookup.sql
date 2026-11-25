-- Owning component: event-log (schema event_log; thread history lookup; additive, idempotent).
-- A thread's history read (Platform API GET /v1/threads/:id/events) filters on payload keys
-- (threadId, senderThreadId, roomId / room_id). Under the tenant_isolation policy a predicate
-- using ->> is not leakproof, so Postgres never uses it as an index condition for
-- platform_api_reader (or for event_log_owner, since the table has FORCE ROW LEVEL SECURITY):
-- every read walked all of the caller's events. Measured on 300k events per tenant: 131 ms,
-- 66k buffers, Bitmap Index Scan on user_id only.
-- The lookup is therefore two SECURITY DEFINER functions that return EVENT IDS ONLY, never
-- payloads, over the indexes of 0231; Platform API then reads the rows by primary key as
-- platform_api_reader, so tenant_isolation still decides which content is visible. Their owner,
-- event_log_thread_lookup, is NOLOGIN NOINHERIT, may SELECT only the five columns the functions
-- read and may write nothing. Its own SELECT policy is USING (true) for that role alone, which
-- Postgres folds away so the payload indexes are usable; the functions filter
-- user_id = NULLIF(current_setting('app.user_id', true), '') in every arm, so an unset or empty
-- app.user_id returns no ids. EXECUTE is for platform_api_reader only.
-- Membership: CREATE ROLE by a non-superuser CREATEROLE migrator leaves it an ADMIN-only grant
-- (no INHERIT, no SET; grantor the bootstrap superuser), which it cannot revoke. Owning the
-- functions needs INHERIT and SET, so the migrator grants itself both here and revokes that
-- grant at the end. When this migration ends, that ADMIN-only grant is the role's only
-- membership: it lets the migrator grant or revoke the role, not act as it or use its policy.
-- Locks: DROP POLICY / CREATE POLICY take an ACCESS EXCLUSIVE lock on event_log.event, held until
-- this migration commits, so reads and appends of the event log wait for the rest of it. They
-- run last, after the functions, and nothing here builds an index or reads rows, so that is
-- short; lock_timeout bounds the wait to get the lock (on a timeout the transaction rolls back
-- and the next migrate run retries the file). The other statements take no lock on
-- event_log.event stronger than ACCESS SHARE.
-- event_log.event is append-only: no row is changed.
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'event_log_thread_lookup') THEN
    CREATE ROLE event_log_thread_lookup NOLOGIN NOINHERIT;
  END IF;
END
$$;
ALTER ROLE event_log_thread_lookup NOLOGIN NOINHERIT;
GRANT event_log_thread_lookup TO CURRENT_USER WITH INHERIT TRUE, SET TRUE;

GRANT USAGE ON SCHEMA event_log TO event_log_thread_lookup;
GRANT SELECT (id, user_id, task_id, type, payload) ON event_log.event TO event_log_thread_lookup;

-- event_log.thread_event_ids: the caller's newest thread item ids of one thread or room, before
-- p_before (NULL: the newest), newest first, at most p_limit and never more than 500 (a NULL or
-- non-positive p_limit returns none). The arms match platform-api's THREAD_EVENTS_SQL; an
-- agent.message id is a candidate only, since its runtime.agent_message row decides whether it
-- is shown. 'ZZZZZZZZZZZZZZZZZZZZZZZZZZ' sorts after every ULID, so "no cursor" stays a range.
-- Each arm orders by its 0231 index's columns (user_id, key, id): user_id and the key are fixed
-- by its WHERE, so that is newest first, and only that index can supply the order. Ordered by id
-- alone, the planner could not use the index's order (user_id is compared as text, a cast of the
-- ulid domain, so its equality does not make the column redundant): it walked event_pkey
-- backward through every newer event of every user, or, under the generic plan a SQL function
-- switches to after five calls, read and sorted every thread event before the cursor.
-- Ordering by the index's columns is not enough on its own: the key comparison (->>) is not
-- leakproof, so under row-level security it never makes the key column redundant, and an index
-- on the key alone (event_thread_id_idx, every user's events) or a bitmap scan plus a sort still
-- competes on cost, which misestimates a key many users share. enable_sort and
-- enable_incremental_sort off make the planner take, per arm, the plan with no sort node, which
-- only the 0231 index provides; a sort remains only where every plan needs one (the merged
-- result, the judge blocks of several tasks).
-- The judge-block arm reads every task.created of the thread (a block can sort before its
-- task's task.created), ordered like the index so that it is read from the index too, then each
-- task's newest blocks before the cursor.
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

-- event_log.thread_open_task_ids: the caller's task.created ids of one thread before p_before
-- (NULL: the newest) whose task has no task.completed, task.failed or task.cancelled event yet
-- (the finished test of platform-api's task-status.ts), newest first, same limit rule. It walks
-- the thread's task.created events (0231) back from the cursor, in index order as above, until it
-- has p_limit unfinished ones.
DROP FUNCTION IF EXISTS event_log.thread_open_task_ids(text, text, integer);
CREATE FUNCTION event_log.thread_open_task_ids(p_thread_id text, p_before text, p_limit integer)
RETURNS TABLE (id text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, event_log
SET enable_sort = off
SET enable_incremental_sort = off
AS $$
  SELECT e.id FROM event_log.event e
   WHERE e.user_id = NULLIF(current_setting('app.user_id', true), '')
     AND e.payload->>'threadId' = p_thread_id AND e.type = 'task.created'
     AND e.id < COALESCE(p_before, 'ZZZZZZZZZZZZZZZZZZZZZZZZZZ')
     AND NOT EXISTS (
       SELECT 1 FROM event_log.event f
        WHERE f.user_id = NULLIF(current_setting('app.user_id', true), '')
          AND f.task_id = e.task_id
          AND f.type IN ('task.completed', 'task.failed', 'task.cancelled'))
   ORDER BY e.user_id DESC, e.payload->>'threadId' DESC, e.id DESC
   LIMIT LEAST(GREATEST(p_limit, 0), 500)
$$;
ALTER FUNCTION event_log.thread_open_task_ids(text, text, integer) OWNER TO event_log_thread_lookup;
REVOKE EXECUTE ON FUNCTION event_log.thread_open_task_ids(text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION event_log.thread_open_task_ids(text, text, integer) TO platform_api_reader;
REVOKE CREATE ON SCHEMA event_log FROM event_log_thread_lookup;

DROP POLICY IF EXISTS thread_lookup_read ON event_log.event;
CREATE POLICY thread_lookup_read ON event_log.event FOR SELECT TO event_log_thread_lookup
  USING (true);

REVOKE event_log_thread_lookup FROM CURRENT_USER;
