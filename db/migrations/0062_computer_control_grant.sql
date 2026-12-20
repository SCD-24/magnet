CREATE TABLE IF NOT EXISTS computer.control_grant (
  agent_id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  renew_until timestamptz NOT NULL
);

ALTER TABLE computer.control_grant OWNER TO computer_owner;

ALTER TABLE computer.control_grant ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.control_grant FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.control_grant;
CREATE POLICY tenant_isolation ON computer.control_grant
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (
    user_id = current_setting('app.user_id', true)
    AND agent_id IN (
      SELECT id FROM registry.agent WHERE owner_id = current_setting('app.user_id', true))
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON computer.control_grant TO platform_api_computer;
