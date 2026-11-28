-- Owning component: operational-store (the signed instance license lease; additive, idempotent).
-- One row for the whole server holds the latest lease that the license server issued for this
-- instance, and the result of the last renewal attempt (#977).
-- It is server state, not tenant data, so it has no user_id and no row-level security (as
-- runtime.instance, 0245, and runtime.instance_license, 0246).
--
-- DISPLAY-CACHE RULE. response_jws is the raw signed token from the license server and is the
-- only source of truth. Every other decoded column (kid, key_id, tier, max_accounts, issued_at,
-- expires_at, last_server_time) is a display cache: it is written from the verified token so an
-- administrator can read it, and it must never drive the account cap or any other decision. The
-- cap comes from a signature check in platform-api, which passes the verified value into the
-- registry functions as a parameter. No SQL function reads this table.
--
-- Only role platform_api_license may read or write the table (SELECT, INSERT, UPDATE). It never
-- deletes the row, so DELETE is not granted. No other role, and no SECURITY DEFINER function,
-- gets any privilege on it. platform_api_reader gets nothing on this table.
-- Platform API reaches the role with SET LOCAL ROLE inside a transaction (as 0246).
-- A CHECK on a constant column keeps it to one row.
-- Locks: CREATE TABLE on a new table; no existing table is locked.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_license') THEN
    CREATE ROLE platform_api_license NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'platform_api_license', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_api_license TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS runtime.instance_lease (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  status text NOT NULL CHECK (status IN ('none', 'active', 'revoked', 'invalid')),
  response_jws text,
  kid text,
  key_id text,
  tier text,
  max_accounts integer,
  issued_at timestamptz,
  expires_at timestamptz,
  last_server_time timestamptz,
  last_attempt_at timestamptz,
  last_success_at timestamptz,
  last_renewal_ok boolean,
  last_error text
);

ALTER TABLE runtime.instance_lease OWNER TO runtime_owner;

COMMENT ON TABLE runtime.instance_lease IS
  'Signed instance license lease, one row. response_jws (the raw signed token) is the only source of truth; every decoded column is a display cache and must never drive the account cap.';
COMMENT ON COLUMN runtime.instance_lease.response_jws IS
  'Raw signed token from the license server; the only source of truth. Display-cache rule: the decoded columns beside it are a display cache and must never drive the account cap or any other decision.';
COMMENT ON COLUMN runtime.instance_lease.max_accounts IS
  'Display cache only, decoded from response_jws. Never the account cap: platform-api verifies response_jws and passes the cap into the registry functions as a parameter.';

GRANT USAGE ON SCHEMA runtime TO platform_api_license;
GRANT SELECT, INSERT, UPDATE ON runtime.instance_lease TO platform_api_license;

-- Dev service role may SET ROLE to the NOLOGIN role, only where it exists, and does not inherit it: the dev service
-- role has no access to the table on its own, only inside the SET LOCAL ROLE transaction (as 0246).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    EXECUTE 'GRANT platform_api_license TO magnet_platform_api WITH INHERIT FALSE, SET TRUE';
  END IF;
END
$$;
