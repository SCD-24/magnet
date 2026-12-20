ALTER TABLE computer.shared_object_release
  ADD COLUMN IF NOT EXISTS delete_after timestamptz NOT NULL
  DEFAULT clock_timestamp() + interval '7 days';

CREATE INDEX IF NOT EXISTS shared_object_release_user_delete_after
  ON computer.shared_object_release (user_id, delete_after);
CREATE INDEX IF NOT EXISTS shared_object_release_delete_after
  ON computer.shared_object_release (delete_after);

DROP POLICY IF EXISTS sweep_scan ON computer.shared_object_release;
CREATE POLICY sweep_scan ON computer.shared_object_release
  FOR SELECT TO computer_owner USING (true);

CREATE OR REPLACE FUNCTION computer.users_with_due_releases(p_limit integer)
RETURNS TABLE (user_id text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, computer
AS $$
  SELECT r.user_id::text
  FROM computer.shared_object_release r
  WHERE r.delete_after <= clock_timestamp()
  GROUP BY r.user_id
  ORDER BY min(r.delete_after)
  LIMIT greatest(least(p_limit, 1000), 1)
$$;
ALTER FUNCTION computer.users_with_due_releases(integer) OWNER TO computer_owner;
REVOKE ALL ON FUNCTION computer.users_with_due_releases(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.users_with_due_releases(integer) TO computer_service;
