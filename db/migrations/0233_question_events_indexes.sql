-- Owning component: event-log (schema event_log; question.* event indexes; additive, idempotent).
-- Agent option questions (#955): question.asked, question.answered and question.expired events.
-- 1. event_user_question_thread_idx: a thread's or room's question events by newest id, for the
--    question arm of event_log.thread_event_ids (0234). Same shape as the room arms' indexes of
--    0231: (user_id, key, id), so the arm can read its range in id order; the type test is the
--    arm's, verbatim, so the planner can prove the index usable.
-- 2. event_user_question_id_idx: one question's events by question id (payload id), so the answer
--    route reads only the caller's question events instead of walking all of their events.
-- 3. question_answered_once_idx: one question.answered per question and user, so a double click
--    or a race inserts once through INSERT ... ON CONFLICT DO NOTHING (Platform API, 0235 admits
--    the insert). The event log stays append-only: no row is changed.
-- Locks: each CREATE INDEX (not CONCURRENTLY: the migrator runs every file inside a transaction)
-- takes a SHARE lock on event_log.event until this migration commits, so appends wait for the
-- three builds; reads continue. They are their own migration so that the builds run in a
-- transaction that holds no ACCESS EXCLUSIVE lock (0235's CREATE POLICY takes one). lock_timeout
-- bounds only the wait for the lock; on a timeout the transaction rolls back and the next migrate
-- run retries the file. No question.* event exists before this change, so the indexes start empty.
SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS event_user_question_thread_idx
  ON event_log.event (user_id, (payload->>'threadId'), id)
  WHERE type LIKE 'question.%';
CREATE INDEX IF NOT EXISTS event_user_question_id_idx
  ON event_log.event (user_id, (payload->>'id'), id)
  WHERE type LIKE 'question.%';
CREATE UNIQUE INDEX IF NOT EXISTS question_answered_once_idx
  ON event_log.event (user_id, (payload->>'id'))
  WHERE type = 'question.answered';
