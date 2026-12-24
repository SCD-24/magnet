SET LOCAL lock_timeout = '5s';

GRANT USAGE ON SCHEMA runtime TO platform_api_threads;
GRANT SELECT (id, user_id, thread_id, agent_id, text, taint, source, created_at)
  ON runtime.decision_record TO platform_api_threads;
