-- Owning component: operational-store (shared-folder object releases; additive, idempotent).
-- Refs #1430 (the retention sweep, first slice). Builds on 0305.
--
-- 1. computer.shared_object_release.delete_after: the earliest time the sweep may delete the object,
--    the database clock plus the retention window. It is filled by this column default, so neither
--    platform-api nor computer-runtime passes a value and no request can set it; the writers' upsert
--    moves it forward with released_at (delete_after = EXCLUDED.delete_after), so the window runs
--    from the LAST release. The window is the 7 days below: this default is the one place it is
--    written (computer-runtime names it RELEASE_WINDOW_SECS and a Postgres test pins the two
--    together). Changing the window is a new migration; rows already written keep their time.
--    Rows that exist when this runs get the time of this migration plus 7 days (see below).
-- 2. computer.users_with_due_releases(limit): the user ids with a release due now. The sweep works
--    one tenant at a time under row-level security (app.user_id), but it must first learn which
--    tenants have work, and FORCE RLS lets a tenant-scoped role see only its own rows. The function
--    is SECURITY DEFINER as computer_owner, returns user ids only (never keys or times), is
--    executable by computer_service only, and computer_owner gets a SELECT-only policy for it.
-- The sweep re-checks computer.shared_file under lock_user before each delete, so a row says only
-- "this key was released", never "this key is unreferenced". Nothing calls the sweep yet.
-- Locks: the ADD COLUMN rewrites the table under ACCESS EXCLUSIVE; it holds only release rows.

-- ADD COLUMN with a volatile default fills the existing rows in the same statement. An UPDATE
-- backfill would not: the migrator sets no app.user_id, so FORCE RLS would hide every row from it.
-- Existing rows therefore get this migration's time plus 7 days: later than released_at plus
-- 7 days, never earlier, so no object is deleted sooner than the window.
ALTER TABLE computer.shared_object_release
  ADD COLUMN IF NOT EXISTS delete_after timestamptz NOT NULL
  DEFAULT clock_timestamp() + interval '7 days';

-- One tenant's due keys, oldest first (the sweep's per-user scan); delete_after alone finds the
-- tenants with anything due.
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
