import pg from 'pg';

/** NOLOGIN test role standing in for `magnet_platform_api`; shared by every platform-api test. */
export const API_TEST_ROLE = 'platform_api_e2e_test';

/** The production login role whose memberships the test role must mirror. */
const PRODUCTION_API_ROLE = 'magnet_platform_api';

/**
 * Creates the test role if missing and grants it every role `magnet_platform_api`
 * holds, directly or through nested membership, so a role added by a future
 * migration reaches the tests without editing a list here. Roles are cluster-wide
 * and test files run in parallel, so the whole check-then-grant is serialized.
 */
const ENSURE_API_ROLE_SQL = `DO $$
DECLARE
  held text;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('magnet-e2e-api-role'));
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${PRODUCTION_API_ROLE}') THEN
    RAISE EXCEPTION 'role ${PRODUCTION_API_ROLE} does not exist; run the migrations first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${API_TEST_ROLE}') THEN
    CREATE ROLE ${API_TEST_ROLE} NOLOGIN;
  END IF;
  -- createrole_self_grant gives the creator INHERIT membership, so the RESTRICTIVE
  -- insert policies on the roles granted below would bind the creator too. Keep SET
  -- (tests SET ROLE into the role) but drop INHERIT; runs every time to repair a
  -- cluster where an earlier run left the inheriting grant behind.
  IF pg_has_role(current_user, '${API_TEST_ROLE}', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT %I TO %I WITH INHERIT FALSE, SET TRUE', '${API_TEST_ROLE}', current_user);
  END IF;
  FOR held IN
    WITH RECURSIVE held(oid) AS (
      SELECT am.roleid FROM pg_auth_members am
        JOIN pg_roles m ON m.oid = am.member WHERE m.rolname = '${PRODUCTION_API_ROLE}'
      UNION
      SELECT am.roleid FROM pg_auth_members am JOIN held h ON am.member = h.oid
    )
    SELECT r.rolname FROM pg_roles r JOIN held h ON h.oid = r.oid
  LOOP
    IF NOT pg_has_role('${API_TEST_ROLE}', held, 'MEMBER') THEN
      EXECUTE format('GRANT %I TO %I', held, '${API_TEST_ROLE}');
    END IF;
  END LOOP;
END $$`;

/**
 * Ensure the platform-api test role exists with all of `magnet_platform_api`'s roles.
 * @param url - connection string of a login role allowed to create and grant roles.
 * @returns the role name to `SET ROLE` to on every platform-api test connection.
 */
export async function ensureApiTestRole(url: string): Promise<string> {
  const login = new pg.Pool({ connectionString: url });
  try {
    await login.query(ENSURE_API_ROLE_SQL);
  } finally {
    await login.end();
  }
  return API_TEST_ROLE;
}
