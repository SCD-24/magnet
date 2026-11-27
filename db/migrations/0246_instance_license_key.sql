-- Owning component: operational-store (the license key an admin pastes in Settings; additive,
-- idempotent). #977, phase 1 slice E.
-- One row for the whole server holds the signed license key and its key_id. It is server state, not
-- tenant data, so it has no user_id and no row-level security (as runtime.instance, 0245).
-- The key is not a credential for anything else: it only proves a registration, and it is
-- verified offline. It does name the holder, and a pasted key works on any server, so it is kept
-- out of runtime.instance on purpose: a write grant on that table would also let a role change
-- first_started_at, which restarts the 30-day trial. Here only platform_api_license can read or
-- write it. platform_api_reader gets nothing on this table.
-- Platform API reaches the role with SET LOCAL ROLE inside a transaction. It never deletes the row
-- (there is no "remove key" in this version), so DELETE is not granted.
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

CREATE TABLE IF NOT EXISTS runtime.instance_license (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  license_key text NOT NULL CHECK (length(license_key) BETWEEN 1 AND 4096),
  key_id text NOT NULL CHECK (length(key_id) BETWEEN 1 AND 128),
  set_by public.ulid NOT NULL,
  set_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE runtime.instance_license OWNER TO runtime_owner;

GRANT USAGE ON SCHEMA runtime TO platform_api_license;
GRANT SELECT, INSERT, UPDATE ON runtime.instance_license TO platform_api_license;

-- Dev service role may SET ROLE to the NOLOGIN role, only where it exists, and does not inherit it: the dev service
-- role has no access to the table on its own, only inside the SET LOCAL ROLE transaction (as 0027 and 0063).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    EXECUTE 'GRANT platform_api_license TO magnet_platform_api WITH INHERIT FALSE, SET TRUE';
  END IF;
END
$$;
