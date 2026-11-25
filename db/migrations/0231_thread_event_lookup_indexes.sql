-- Owning component: event-log (schema event_log; thread history lookup indexes; additive, idempotent).
-- Indexes for the id-only thread history lookup functions of 0232 (Platform API
-- GET /v1/threads/:id/events). Every index starts with user_id and ends with id, so one thread's
-- or room's newest events before a cursor are a bounded backward range scan: 0232 orders each arm
-- by the index's own columns, which event_pkey cannot supply, so the planner reads this range in
-- id order and stops at the limit instead of walking event_pkey or sorting the whole thread.
-- event_user_thread_idx holds only the event types 0232's thread arm returns, so that walk skips
-- no other thread events (step.model_call, tool.*). They are their own
-- migration so that the builds run in a transaction that holds no ACCESS EXCLUSIVE lock (0232's
-- CREATE POLICY takes one).
-- Locks: each CREATE INDEX (not CONCURRENTLY: the migrator runs every file inside a transaction)
-- takes a SHARE lock on event_log.event and holds it until this migration commits, so appends to
-- the event log wait for all seven builds; reads continue. lock_timeout bounds only the wait to
-- get that lock (behind an open writing transaction, while new appends queue behind the
-- migration), not the builds. On a timeout the transaction rolls back, nothing is recorded in
-- schema_migrations, and the next migrate run retries the file (IF NOT EXISTS: an index that
-- already exists is not rebuilt, though its SHARE lock is still taken).
-- event_log.event is append-only: no row is changed.
SET LOCAL lock_timeout = '5s';

-- The predicate's type test is the thread arm's, verbatim: the planner proves the index usable
-- only from an identical clause.
CREATE INDEX IF NOT EXISTS event_user_thread_idx
  ON event_log.event (user_id, (payload->>'threadId'), id)
  WHERE (payload->>'threadId') IS NOT NULL
    AND (type IN ('message.received', 'agent.reply', 'agent.message',
           'agent.message.dropped', 'brain.lesson_served', 'agent_wake.event_abandoned')
         OR type LIKE 'task.%');
-- A thread's task.created events: thread_open_task_ids walks them newest first, and
-- thread_event_ids' judge-block arm reads the thread's tasks from them.
CREATE INDEX IF NOT EXISTS event_user_thread_task_created_idx
  ON event_log.event (user_id, (payload->>'threadId'), id)
  WHERE type = 'task.created';
-- One task's task.created, by task id: Platform API reads it with plain row-level security for
-- the tasks a history page ends that began before it (the page's endedTasks) and for the tasks of
-- pending secret requests (their threadId). task_id = ANY(...) is leakproof, so it is an index
-- condition under tenant_isolation; event_task_id_idx would read every event of the task (every
-- model call and tool event) to find this one.
CREATE INDEX IF NOT EXISTS event_user_task_created_idx
  ON event_log.event (user_id, task_id, id)
  WHERE type = 'task.created';
CREATE INDEX IF NOT EXISTS event_user_sender_thread_idx
  ON event_log.event (user_id, (payload->>'senderThreadId'), id)
  WHERE type = 'agent.message';
CREATE INDEX IF NOT EXISTS event_user_room_idx
  ON event_log.event (user_id, (payload->>'roomId'), id)
  WHERE type LIKE 'room.%';
CREATE INDEX IF NOT EXISTS event_user_room_snake_idx
  ON event_log.event (user_id, (payload->>'room_id'), id)
  WHERE type LIKE 'room.%';
-- Judge blocks only, for thread_event_ids' judge-block arm: one task's blocks before the cursor,
-- newest first. Without it that arm walked event_pkey backward from the cursor through every
-- older event (of all users), filtering for the user's rare judge blocks.
CREATE INDEX IF NOT EXISTS event_user_judge_block_idx
  ON event_log.event (user_id, task_id, id)
  WHERE type = 'policy.decision' AND (payload->>'outcome') = 'block'
    AND (payload->>'stage') = 'judge';
