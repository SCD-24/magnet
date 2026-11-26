-- Owning component: operational-store (adds question.expired to runtime_insert_types; one partial
-- unique index on event_log.event; additive, idempotent).
-- Agent option questions (#973): agent-runtime owns expiry. When a task's wait for an answer runs
-- out, or the task is cancelled or fails while a question is open, agent-runtime appends
-- question.expired {id, threadId} (system trust, source agent-runtime) so the card closes in every
-- open client and POST /v1/questions/:id/answer answers 404 (0235's route already does).
-- 1. runtime_insert_types (0167): the runtime_service role may also insert question.expired, and
--    only with trust 'system' and source 'agent-runtime'. Nothing else about the policy changes.
-- 2. question_expired_once_idx: one question.expired per question and user, so a retried activity
--    or a second closer (timer and cancel) inserts once through INSERT ... ON CONFLICT DO
--    NOTHING. The twin of question_answered_once_idx (0233) and question_asked_once_idx (0237).
-- Locks: CREATE INDEX (not CONCURRENTLY: the migrator runs every file inside a transaction) takes
-- a SHARE lock on event_log.event until this migration commits, so appends wait for the build;
-- reads continue. DROP POLICY / CREATE POLICY take an ACCESS EXCLUSIVE lock until it commits;
-- lock_timeout bounds only the wait for the lock (on a timeout the transaction rolls back and the
-- next migrate run retries the file). No question.expired event exists before this change, so the
-- index starts empty and builds at once.
SET LOCAL lock_timeout = '5s';

CREATE UNIQUE INDEX IF NOT EXISTS question_expired_once_idx
  ON event_log.event (user_id, (payload->>'id'))
  WHERE type = 'question.expired';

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
  );
