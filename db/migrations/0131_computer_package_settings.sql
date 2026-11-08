-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- One row per user holds the package settings. auto_reinstall says whether packages the user
-- already approved (computer.approved_package, 0077) are reinstalled on a reset VM without
-- asking; a missing row means the default, true.
CREATE TABLE IF NOT EXISTS computer.user_package_settings (
  user_id public.ulid PRIMARY KEY,
  auto_reinstall boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE computer.user_package_settings OWNER TO computer_owner;

ALTER TABLE computer.user_package_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.user_package_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.user_package_settings;
CREATE POLICY tenant_isolation ON computer.user_package_settings
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT USAGE ON SCHEMA computer TO computer_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON computer.user_package_settings TO computer_service;
