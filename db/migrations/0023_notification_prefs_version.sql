ALTER TABLE registry.agent_notification_prefs
  ADD COLUMN IF NOT EXISTS version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE registry.agent_notification_prefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_notification_prefs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON registry.agent_notification_prefs;
CREATE POLICY tenant_isolation ON registry.agent_notification_prefs
  USING (agent_id IN (SELECT a.id FROM registry.agent a
    WHERE a.owner_id = current_setting('app.user_id', true)))
  WITH CHECK (agent_id IN (SELECT a.id FROM registry.agent a
    WHERE a.owner_id = current_setting('app.user_id', true)));
