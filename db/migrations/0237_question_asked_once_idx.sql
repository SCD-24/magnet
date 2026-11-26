-- Owning component: event-log (schema event_log; question.asked uniqueness; additive, idempotent).
-- Agent option questions (#963): the agent-side writer derives a question's id from the Guard
-- request id of the call that asks it, so a retried or resumed step asks the same question again.
-- question_asked_once_idx: one question.asked per question id and user, so a retry inserts once
-- through INSERT ... ON CONFLICT DO NOTHING (Agent Worker, 0238 admits the insert). The event log
-- stays append-only: no row is changed. It is the twin of question_answered_once_idx (0233).
-- Locks: CREATE INDEX (not CONCURRENTLY: the migrator runs every file inside a transaction) takes a
-- SHARE lock on event_log.event until this migration commits, so appends wait for the build; reads
-- continue. It is its own migration so that the build runs in a transaction that holds no ACCESS
-- EXCLUSIVE lock (0238's CREATE POLICY takes one). lock_timeout bounds only the wait for the lock;
-- on a timeout the transaction rolls back and the next migrate run retries the file. No
-- question.asked event exists before this change, so the index starts empty.
SET LOCAL lock_timeout = '5s';

CREATE UNIQUE INDEX IF NOT EXISTS question_asked_once_idx
  ON event_log.event (user_id, (payload->>'id'))
  WHERE type = 'question.asked';
