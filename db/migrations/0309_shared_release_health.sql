CREATE OR REPLACE FUNCTION computer.shared_release_health(p_mark_age_secs integer)
RETURNS TABLE (
  release_rows bigint,
  marks_total bigint,
  marks_stale bigint,
  oldest_mark_age_secs bigint,
  oldest_overdue_age_secs bigint
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, computer
AS $$
  SELECT
    count(*),
    count(r.delete_attempted_at),
    count(*) FILTER (
      WHERE r.delete_attempted_at
            < clock_timestamp() - greatest(least(p_mark_age_secs, 2678400), 0) * interval '1 second'
    ),
    coalesce(max(floor(extract(epoch FROM clock_timestamp() - r.delete_attempted_at))), 0)::bigint,
    coalesce(max(floor(extract(epoch FROM clock_timestamp() - r.delete_after)))
             FILTER (WHERE r.delete_after <= clock_timestamp()), 0)::bigint
  FROM computer.shared_object_release r
$$;
ALTER FUNCTION computer.shared_release_health(integer) OWNER TO computer_owner;
REVOKE ALL ON FUNCTION computer.shared_release_health(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.shared_release_health(integer) TO computer_service;
