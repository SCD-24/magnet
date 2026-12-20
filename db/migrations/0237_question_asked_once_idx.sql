SET LOCAL lock_timeout = '5s';

CREATE UNIQUE INDEX IF NOT EXISTS question_asked_once_idx
  ON event_log.event (user_id, (payload->>'id'))
  WHERE type = 'question.asked';
