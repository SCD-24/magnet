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
