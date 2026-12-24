SET LOCAL lock_timeout = '5s';

GRANT USAGE ON SCHEMA runtime TO memory_engine_reader;
GRANT SELECT (id, user_id, thread_id, agent_id, text, taint, source, created_at)
  ON runtime.decision_record TO memory_engine_reader;
