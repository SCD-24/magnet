-- Pre-deploy check for EXISTING deployments (#837, follow-up to #830 / PR #832).
--
-- Since #832 a non-deny policy."grant" whose `actions` list is NULL covers no action of its tool:
-- every call of that tool is blocked with `action_not_granted`. Migrations 0222/0223 add the column
-- and backfill the list from the agent's active definition, and the registry keeps it in sync, but a
-- grant whose tool is in no entry of the active definition stays NULL. It must pass before the new
-- policy-guard serves traffic, and again after any restore of an older backup.
--
-- Order: 1. apply the migrations (Compose: `docker compose run --rm migrate`; Helm: the migrator
-- Job), 2. run this check, 3. roll out policy-guard. An error "column actions does not exist" means
-- step 1 has not run yet.
--
-- It lists each tool with NULL-action grants (the query of #837) as WARNING lines and then fails
-- (psql exit code 3 with ON_ERROR_STOP) when there is any. policy."grant" has FORCE ROW LEVEL
-- SECURITY, so a role without BYPASSRLS sees no rows and the query would pass falsely; the script
-- refuses such a role instead. Run it as the Postgres admin (superuser) role, never as a service
-- login. search_path is pinned to pg_catalog: a database owner can set a search_path that would
-- otherwise let its own objects shadow the names below and run as the superuser (CVE-2018-1058).
--
-- Compose (from the repo root; the password stays inside the container):
--   docker compose exec -T postgres sh -c 'psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d magnet' \
--     < infra/policy-upgrade/check-null-grant-actions.sql
-- Helm / any host with psql: admin login in PGHOST/PGUSER, the password from ~/.pgpass (PGPASSFILE)
-- or the secret store (never typed inline), and PGSSLMODE=verify-full for a remote server:
--   psql -X -v ON_ERROR_STOP=1 -d magnet -f infra/policy-upgrade/check-null-grant-actions.sql
--
-- It only reads (in a READ ONLY transaction). Exit code 0 and "no grant without an action list in
-- database <name>" means the deploy may proceed; check that <name> is the deployment's database.
\set ON_ERROR_STOP 1
SET search_path = pg_catalog, pg_temp;
BEGIN READ ONLY;

DO $check$
DECLARE
  r record;
  tools int := 0;
BEGIN
  IF NOT coalesce((SELECT rolsuper OR rolbypassrls FROM pg_catalog.pg_roles
                    WHERE rolname = current_user), false) THEN
    RAISE EXCEPTION 'check-null-grant-actions: role % has no BYPASSRLS; row-level security would hide grants, run it as the admin role', current_user;
  END IF;
  FOR r IN
    SELECT tool_id, pg_catalog.count(*) AS grants
      FROM policy."grant"
     WHERE actions IS NULL AND mode OPERATOR(pg_catalog.<>) 'deny'
     GROUP BY 1
     ORDER BY 1
  LOOP
    tools := tools + 1;
    RAISE WARNING 'grant without an action list: tool_id=% grants=%', coalesce(r.tool_id, '<NULL>'), r.grants;
  END LOOP;
  IF tools > 0 THEN
    RAISE EXCEPTION 'check-null-grant-actions: % tool(s) in database % have non-deny grants with NULL actions; every action of those tools would be blocked (action_not_granted)', tools, current_database();
  END IF;
  RAISE NOTICE 'check-null-grant-actions: no grant without an action list in database %', current_database();
END
$check$;

COMMIT;
