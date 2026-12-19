-- Owning component: operational-store and event-log (the notice that a user's computer restarted,
-- #182 WP-1b; additive, idempotent).
-- When a restore cold-boots, agent-runtime reads computer.restore_fell_back (0340) and appends
-- thread.computer_restarted {threadId, kind, sourceEventId} to the user's 1:1 thread(s). No text:
-- the web app owns the wording. Each policy is re-created from its newest definition with every
-- predicate kept and only the new type added:
-- 1. runtime_insert_types (newest definition: 0279): + thread.computer_restarted, system trust,
--    source agent-runtime, and both payload keys of computer_restarted_uq present (a NULL key would
--    skip the unique index). Only agent-runtime may write it (no other role's policy admits it).
-- 2. scheduler_subscriber_read (newest definition: 0310): + thread.computer_restarted in the NOT IN
--    list (platform-internal; the policy is a deny-list, so a type left out would be readable).
-- 3. runtime_subscriber_read (newest definition: 0315): + computer.restore_fell_back, which 0340
--    left out until its subscriber existed (services/agent-runtime/src/subscriber-read-types.db.test.ts).
-- 4. event_user_thread_computer_restarted_idx: the thread's notices, newest first (as 0276 does for
--    thread.compacted), and event_log.thread_event_ids re-created from its newest definition (0276)
--    with every arm kept verbatim and one arm added. Owner, SECURITY DEFINER, search_path and
--    EXECUTE grants are as in 0276; every arm, the new one too, filters by the caller's user_id.
-- 5. computer_restarted_uq: one notice per (user, thread, source event). agent-runtime inserts
--    with ON CONFLICT DO NOTHING, so two runtimes replaying one event cannot both write it. The
--    type is new, so no row can violate the index.
-- Keep the type in step with EVENT_TYPES in packages/runtime-contracts/src/index.ts.
-- Locks: DROP POLICY / CREATE POLICY take an ACCESS EXCLUSIVE lock on event_log.event until this
-- migration commits, and CREATE INDEX (not CONCURRENTLY: the migrator runs every file inside a
-- transaction) a SHARE lock; both indexes hold only thread.computer_restarted events, which
-- nothing may append yet, so the builds are near instant. lock_timeout bounds only the wait for the
-- lock; on a timeout the transaction rolls back and the next migrate run retries the file.
-- Membership: as in 0276, owning the function needs INHERIT and SET on event_log_thread_lookup, so
-- the migrator grants itself both here and revokes that grant at the end.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS runtime_insert_types ON event_log.event;
CREATE POLICY runtime_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO runtime_service
  WITH CHECK (
    (type LIKE 'task.%' AND type NOT IN ('task.feedback', 'task.cancel_requested')
     AND trust = 'system')
    OR (type = 'agent.message' AND trust = 'untrusted' AND source LIKE 'agent:%')
    OR (type = 'agent.message.dropped' AND trust = 'system' AND source = 'agent-runtime')
    OR (type IN ('room.wake_capped', 'room.mention_ignored', 'room.no_target',
                 'agent_wake.event_abandoned')
        AND trust = 'system' AND source = 'agent-runtime')
    OR (type = 'step.model_call' AND trust = 'untrusted')
    OR (type = 'question.expired' AND trust = 'system' AND source = 'agent-runtime')
    OR (type = 'agent.reply' AND trust = 'system' AND source = 'agent-runtime'
        AND payload->>'via' = 'work_item_notice')
    OR (type = 'thread.compacted' AND trust = 'system' AND source = 'agent-runtime')
    OR (type = 'room.wake_held' AND trust = 'system' AND source = 'agent-runtime')
    OR (type = 'thread.computer_restarted' AND trust = 'system' AND source = 'agent-runtime'
        AND payload->>'threadId' IS NOT NULL AND payload->>'sourceEventId' IS NOT NULL)
  );

DROP POLICY IF EXISTS scheduler_subscriber_read ON event_log.event;
CREATE POLICY scheduler_subscriber_read ON event_log.event
  FOR SELECT TO scheduler_service
  USING (
    type = 'trigger.fired'
    OR (
      type NOT LIKE 'policy.%'
      AND type NOT IN (
        'message.received',
        'task.created',
        'task.completed',
        'task.failed',
        'task.cancelled',
        'task.cancel_requested',
        'step.model_call',
        'agent.reply',
        'approval.requested',
        'approval.decided',
        'trigger.fired',
        'routine.run.skipped',
        'agent.message',
        'agent.message.dropped',
        'room.wake_capped',
        'room.mention_ignored',
        'room.no_target',
        'room.pause_resumed',
        'room.lead_changed',
        'agent_wake.event_abandoned',
        'tool.outcome',
        'tool.started',
        'task.feedback',
        'brain.lesson_served',
        'account.approved',
        'account.rejected',
        'account.erasure_requested',
        'account.erasure_cancelled',
        'question.asked',
        'question.answered',
        'question.expired',
        'work_item.transitioned',
        'thread.compact_requested',
        'thread.compacted',
        'room.paused',
        'room.wake_held',
        'thread.computer_restarted'
      )
    )
  );

DROP POLICY IF EXISTS runtime_subscriber_read ON event_log.event;
CREATE POLICY runtime_subscriber_read ON event_log.event
  FOR SELECT TO runtime_service
  USING (
    type IN (
      'message.received',
      'agent.message',
      'agent.reply',
      'task.failed',
      'task.cancelled',
      'approval.decided',
      'room.pause_resumed',
      'computer.control_changed',
      'agent.deleted',
      'computer.keep_awake_check_due',
      'task.cancel_requested',
      'computer.wake_fired',
      'computer.programs_restored',
      'question.answered',
      'work_item.transitioned',
      'thread.compact_requested',
      'account.erasure_requested',
      'computer.restore_fell_back'
    )
  );

CREATE INDEX IF NOT EXISTS event_user_thread_computer_restarted_idx
  ON event_log.event (user_id, (payload->>'threadId'), id)
  WHERE type = 'thread.computer_restarted';

CREATE UNIQUE INDEX IF NOT EXISTS computer_restarted_uq
  ON event_log.event (user_id, (payload->>'threadId'), (payload->>'sourceEventId'))
  WHERE type = 'thread.computer_restarted';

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
        AND e.type = 'thread.computer_restarted'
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
