-- Owning component: operational-store (per-user preferences; additive, idempotent).
-- One row per user holds UI preferences such as the theme. Platform API reads and writes
-- the row; a missing row means the defaults apply.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_preferences') THEN
    CREATE ROLE platform_api_preferences NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'platform_api_preferences', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_api_preferences TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS runtime.user_preferences (
  user_id public.ulid PRIMARY KEY,
  theme text NOT NULL DEFAULT 'auto' CHECK (theme IN ('auto', 'light', 'dark')),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE runtime.user_preferences OWNER TO runtime_owner;
ALTER TABLE runtime.user_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.user_preferences FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.user_preferences;
CREATE POLICY tenant_isolation ON runtime.user_preferences
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT USAGE ON SCHEMA runtime TO platform_api_preferences;
GRANT SELECT, INSERT, UPDATE ON runtime.user_preferences TO platform_api_preferences;

-- Dev service role inherits the NOLOGIN role, only where it exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    GRANT platform_api_preferences TO magnet_platform_api;
  END IF;
END
$$;
