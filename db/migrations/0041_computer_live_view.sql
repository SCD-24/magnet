-- Owning component: operational-store (live-view state shared by platform-api replicas; additive,
-- idempotent). Issue #195.
-- Platform API is replicated, so two pieces of desktop live-view state cannot live in one
-- process's memory:
--   * view_ticket_redemption: one row per redeemed single-use view ticket (its nonce). The
--     primary key makes redemption atomic across replicas; rows are pruned once the ticket could
--     no longer pass its expiry check.
--   * view_session: one row per open viewer of an agent's desktop. A replica refreshes
--     last_seen_at while its viewer is connected; a row not seen for the live window no longer
--     counts toward the per-desktop viewer cap, so a crashed replica frees its slots.
-- Both are written by the existing platform_api_computer role (no new role) under tenant
-- isolation on app.user_id; the dev service role inherits it through 0037.
CREATE TABLE IF NOT EXISTS computer.view_ticket_redemption (
  nonce text PRIMARY KEY,
  user_id public.ulid NOT NULL,
  expires_at timestamptz NOT NULL,
  redeemed_at timestamptz NOT NULL DEFAULT now()
);
-- Pruning scans by expiry.
CREATE INDEX IF NOT EXISTS view_ticket_redemption_expires_idx
  ON computer.view_ticket_redemption (expires_at);

CREATE TABLE IF NOT EXISTS computer.view_session (
  session_id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
-- The live-session count of one agent's desktop.
CREATE INDEX IF NOT EXISTS view_session_agent_seen_idx
  ON computer.view_session (agent_id, last_seen_at);

ALTER TABLE computer.view_ticket_redemption OWNER TO computer_owner;
ALTER TABLE computer.view_session OWNER TO computer_owner;

ALTER TABLE computer.view_ticket_redemption ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.view_ticket_redemption FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.view_ticket_redemption;
CREATE POLICY tenant_isolation ON computer.view_ticket_redemption
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

ALTER TABLE computer.view_session ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.view_session FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.view_session;
CREATE POLICY tenant_isolation ON computer.view_session
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (
    user_id = current_setting('app.user_id', true)
    AND agent_id IN (
      SELECT id FROM registry.agent WHERE owner_id = current_setting('app.user_id', true))
  );

-- Grants. The view_session WITH CHECK reads registry.agent as the invoking role (granted in 0037).
GRANT USAGE ON SCHEMA computer TO platform_api_computer;
GRANT USAGE ON SCHEMA registry TO platform_api_computer;
GRANT SELECT (id, owner_id) ON registry.agent TO platform_api_computer;
GRANT SELECT, INSERT, DELETE ON computer.view_ticket_redemption TO platform_api_computer;
GRANT SELECT, INSERT, UPDATE, DELETE ON computer.view_session TO platform_api_computer;
