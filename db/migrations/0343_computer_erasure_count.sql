SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION computer.erasure_count(p_user_id text)
RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, computer
AS $$
  SELECT count(*)::integer FROM computer.vm v WHERE v.user_id = p_user_id
$$;
ALTER FUNCTION computer.erasure_count(text) OWNER TO computer_owner;
REVOKE ALL ON FUNCTION computer.erasure_count(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.erasure_count(text) TO computer_owner;
