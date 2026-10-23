-- Owning component: operational-store (take-over state shared by platform-api replicas; additive,
-- idempotent).
-- control_grant: one row per agent whose owner explicitly took over its desktop. Platform API
-- writes it on take_over (after the runtime granted the lock) and deletes it on hand_back
-- (before the runtime is told). The input-holding stream renews renew_until while it lives and
-- asks Policy Guard for a desktop control token only while the row is unexpired, so lock state
-- reported by the runtime alone can never produce a token. Written only by the existing
-- platform_api_computer role (no new role) under tenant isolation on app.user_id; the runtime's
-- computer_service role has no grant on it.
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

-- The WITH CHECK reads registry.agent as the invoking role (granted in 0041).
GRANT SELECT, INSERT, UPDATE, DELETE ON computer.control_grant TO platform_api_computer;
