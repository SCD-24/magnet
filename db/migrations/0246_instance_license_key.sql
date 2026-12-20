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

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    EXECUTE 'GRANT platform_api_license TO magnet_platform_api WITH INHERIT FALSE, SET TRUE';
  END IF;
END
$$;
