-- Owning component: operational-store (channel gateway; additive, idempotent).
CREATE TABLE IF NOT EXISTS registry.channel_identity (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL REFERENCES registry."user" (id),
  kind text NOT NULL CHECK (kind IN ('slack', 'teams', 'email', 'sms')),
  external_user_id text NOT NULL,
  display text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  is_default_notify boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, external_user_id)
);
CREATE INDEX IF NOT EXISTS channel_identity_user_idx ON registry.channel_identity (user_id);
CREATE UNIQUE INDEX IF NOT EXISTS channel_identity_one_default_idx
  ON registry.channel_identity (user_id) WHERE is_default_notify;

CREATE TABLE IF NOT EXISTS registry.channel_link_code (
  code_hash text PRIMARY KEY,
  kind text NOT NULL CHECK (kind IN ('slack', 'teams', 'email', 'sms')),
  external_user_id text NOT NULL,
  display text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '',
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);

CREATE TABLE IF NOT EXISTS registry.channel_thread (
  kind text NOT NULL CHECK (kind IN ('slack', 'teams', 'email', 'sms')),
  conversation_key text NOT NULL,
  user_id public.ulid NOT NULL REFERENCES registry."user" (id),
  thread_id public.ulid NOT NULL,
  PRIMARY KEY (kind, conversation_key, user_id)
);

CREATE TABLE IF NOT EXISTS registry.agent_notification_prefs (
  agent_id public.ulid PRIMARY KEY REFERENCES registry.agent (id),
  quiet_start_min int CHECK (quiet_start_min BETWEEN 0 AND 1439),
  quiet_end_min int CHECK (quiet_end_min BETWEEN 0 AND 1439),
  timezone text NOT NULL DEFAULT 'UTC',
  batch_window_secs int NOT NULL DEFAULT 900 CHECK (batch_window_secs BETWEEN 60 AND 86400)
);

-- Tenant isolation, as for the other registry tables. channel_link_code holds
-- pre-link (tenantless) codes and is reachable only through registry_service.
ALTER TABLE registry.channel_identity OWNER TO registry_owner;
ALTER TABLE registry.channel_link_code OWNER TO registry_owner;
ALTER TABLE registry.channel_thread OWNER TO registry_owner;
ALTER TABLE registry.agent_notification_prefs OWNER TO registry_owner;

ALTER TABLE registry.channel_identity ENABLE ROW LEVEL SECURITY;
ALTER TABLE registry.channel_identity FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON registry.channel_identity;
CREATE POLICY tenant_isolation ON registry.channel_identity
  USING (user_id = current_setting('app.user_id', true));
DROP POLICY IF EXISTS identity_link ON registry.channel_identity;
CREATE POLICY identity_link ON registry.channel_identity FOR ALL TO registry_owner
  USING (current_user = 'registry_owner')
  WITH CHECK (current_user = 'registry_owner');

ALTER TABLE registry.channel_thread ENABLE ROW LEVEL SECURITY;
ALTER TABLE registry.channel_thread FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON registry.channel_thread;
CREATE POLICY tenant_isolation ON registry.channel_thread
  USING (user_id = current_setting('app.user_id', true));

ALTER TABLE registry.agent_notification_prefs ENABLE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_notification_prefs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON registry.agent_notification_prefs;
CREATE POLICY tenant_isolation ON registry.agent_notification_prefs
  USING (agent_id IN (SELECT a.id FROM registry.agent a
    WHERE a.owner_id = current_setting('app.user_id', true)));

-- A channel sender's user is unknown until resolved (cf. registry.resolve_user).
CREATE OR REPLACE FUNCTION registry.resolve_channel_identity(
  p_kind text, p_external_user_id text
)
RETURNS TABLE (identity_id public.ulid, user_id public.ulid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, registry
AS $$
  SELECT c.id, c.user_id FROM registry.channel_identity c
  WHERE c.kind = p_kind AND c.external_user_id = p_external_user_id
$$;
ALTER FUNCTION registry.resolve_channel_identity(text, text) OWNER TO registry_owner;
REVOKE EXECUTE ON FUNCTION registry.resolve_channel_identity(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry.resolve_channel_identity(text, text) TO registry_service;

ALTER TABLE policy.approval ADD COLUMN IF NOT EXISTS channel_code text;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  registry.channel_identity, registry.channel_link_code, registry.channel_thread,
  registry.agent_notification_prefs TO registry_service;

-- Runtime reads approvals to build notifications: column-level read only.
GRANT USAGE ON SCHEMA policy TO runtime_service;
GRANT SELECT (id, user_id, task_id, risk_class, action, action_hash, expires_at, status,
              channel_code)
  ON policy.approval TO runtime_service;
