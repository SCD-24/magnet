SET LOCAL lock_timeout = '5s';

GRANT USAGE ON SCHEMA registry TO computer_owner;
GRANT SELECT (user_id, state, grace_until) ON registry.erasure_request TO computer_owner;

CREATE OR REPLACE FUNCTION computer.erasure_running(p_user_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT EXISTS (
    SELECT 1 FROM registry.erasure_request e
    WHERE e.user_id = p_user_id
      AND e.state = 'running'
      AND e.grace_until <= clock_timestamp()
  )
$$;
ALTER FUNCTION computer.erasure_running(text) OWNER TO computer_owner;
REVOKE ALL ON FUNCTION computer.erasure_running(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.erasure_running(text) TO computer_service;
