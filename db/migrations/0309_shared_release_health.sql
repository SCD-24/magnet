-- Owning component: operational-store (shared-folder object releases; additive, idempotent).
-- Refs #1430 (the alert on long-standing delete_attempted_at marks). Builds on 0305, 0306, 0308.
--
-- computer.shared_release_health(p_mark_age_secs): five counts over ALL tenants' release rows, for
-- the retention sweep to log once per run. The sweep works one tenant at a time under row-level
-- security, and FORCE RLS lets computer_service see only the tenant in app.user_id, so it cannot
-- count across tenants itself. This is the same pattern as users_with_due_releases (0306):
-- SECURITY DEFINER as computer_owner, which reads through the existing SELECT-only policy
-- sweep_scan, executable by computer_service only.
--
-- It returns counts and ages only: never a key, a user id or a time of day.
--   release_rows            rows in the table (what the backfill and the writers recorded)
--   marks_total             rows with delete_attempted_at set
--   marks_stale             marks older than p_mark_age_secs (the alert: an unclear delete the
--                           sweep has not cleared; it keeps SharedStore::commit answering
--                           ObjectMissing for that key until it is)
--   oldest_mark_age_secs    age of the oldest mark, 0 when none
--   oldest_overdue_age_secs how long the longest-overdue row (delete_after passed) has waited, 0
--                           when none: a large value means the sweep is not running or not keeping up
-- p_mark_age_secs is clamped to 0 .. 31 days.
-- Nothing is written, so there is no lock beyond the read.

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
