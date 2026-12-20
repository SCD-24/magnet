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
