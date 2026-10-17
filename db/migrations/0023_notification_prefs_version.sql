-- Owning component: operational-store (per-agent notification prefs: optimistic concurrency; additive).
-- version 1 for rows that already exist (they were written at least once); the registry
-- reports version 0 for an agent with no row. The table-level grant to registry_service from
-- 0017 already covers the new columns.
ALTER TABLE registry.agent_notification_prefs
  ADD COLUMN IF NOT EXISTS version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

-- Restate tenant isolation with an explicit WITH CHECK so a write for another user's agent
-- is rejected independently of the USING default.
ALTER TABLE registry.agent_notification_prefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_notification_prefs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON registry.agent_notification_prefs;
CREATE POLICY tenant_isolation ON registry.agent_notification_prefs
  USING (agent_id IN (SELECT a.id FROM registry.agent a
    WHERE a.owner_id = current_setting('app.user_id', true)))
  WITH CHECK (agent_id IN (SELECT a.id FROM registry.agent a
    WHERE a.owner_id = current_setting('app.user_id', true)));
