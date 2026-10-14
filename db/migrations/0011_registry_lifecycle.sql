-- Owning component: operational-store (registry lifecycle; additive).
-- Policy/grant tables are guard-owned and intentionally absent here.

CREATE TABLE IF NOT EXISTS registry.handle (
  handle text PRIMARY KEY,
  agent_id public.ulid NOT NULL REFERENCES registry.agent (id),
  owner_id public.ulid NOT NULL,
  state text NOT NULL CHECK (state IN ('active', 'reserved')),
  expires_at timestamptz
);
ALTER TABLE registry.handle OWNER TO registry_owner;
ALTER TABLE registry.handle ENABLE ROW LEVEL SECURITY;
ALTER TABLE registry.handle FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON registry.handle;
CREATE POLICY tenant_isolation ON registry.handle
  USING (owner_id = current_setting('app.user_id', true));
-- Handles must resolve across tenants (uniqueness checks, addressing).
DROP POLICY IF EXISTS handle_public_read ON registry.handle;
CREATE POLICY handle_public_read ON registry.handle
  FOR SELECT USING (true);
-- An expired reservation frees the name for anyone, so any tenant may delete it.
DROP POLICY IF EXISTS handle_expired_delete ON registry.handle;
CREATE POLICY handle_expired_delete ON registry.handle
  FOR DELETE USING (state = 'reserved' AND expires_at <= now());

INSERT INTO registry.handle (handle, agent_id, owner_id, state)
SELECT a.handle, a.id, a.owner_id, 'active'
FROM registry.agent a
WHERE a.handle IS NOT NULL
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS registry.deployment (
  id public.ulid PRIMARY KEY,
  agent_id public.ulid NOT NULL REFERENCES registry.agent (id),
  owner_id public.ulid NOT NULL,
  version int NOT NULL,
  kind text CHECK (kind IN ('deploy', 'rollback')),
  previous_version int,
  eval_status text CHECK (eval_status IN ('not_required', 'passed', 'acknowledged_unevaluated')),
  deployed_at timestamptz NOT NULL DEFAULT now(),
  deployed_by text
);
ALTER TABLE registry.deployment OWNER TO registry_owner;
ALTER TABLE registry.deployment ENABLE ROW LEVEL SECURITY;
ALTER TABLE registry.deployment FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON registry.deployment;
CREATE POLICY tenant_isolation ON registry.deployment
  USING (owner_id = current_setting('app.user_id', true));

CREATE TABLE IF NOT EXISTS registry.definition_eval (
  agent_id public.ulid NOT NULL REFERENCES registry.agent (id),
  version int NOT NULL,
  owner_id public.ulid NOT NULL,
  passed boolean NOT NULL,
  report_ref text,
  recorded_at timestamptz DEFAULT now(),
  PRIMARY KEY (agent_id, version)
);
ALTER TABLE registry.definition_eval OWNER TO registry_owner;
ALTER TABLE registry.definition_eval ENABLE ROW LEVEL SECURITY;
ALTER TABLE registry.definition_eval FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON registry.definition_eval;
CREATE POLICY tenant_isolation ON registry.definition_eval
  USING (owner_id = current_setting('app.user_id', true));

ALTER TABLE registry.agent_definition ADD COLUMN IF NOT EXISTS risky boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION registry.agent_definition_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'registry.agent_definition rows cannot be deleted';
  END IF;
  IF NEW.spec IS DISTINCT FROM OLD.spec OR NEW.version IS DISTINCT FROM OLD.version THEN
    RAISE EXCEPTION 'registry.agent_definition spec and version are immutable';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS agent_definition_immutable ON registry.agent_definition;
CREATE TRIGGER agent_definition_immutable
  BEFORE UPDATE OR DELETE ON registry.agent_definition
  FOR EACH ROW EXECUTE FUNCTION registry.agent_definition_immutable();

-- Tools schema.
ALTER TABLE tools.tool_version ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'approved'
  CHECK (status IN ('approved', 'pending_approval', 'revoked'));
ALTER TABLE tools.tool_version ADD COLUMN IF NOT EXISTS description text;
ALTER TABLE tools.tool_version ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now();

ALTER TABLE tools.tool ADD COLUMN IF NOT EXISTS name text;
ALTER TABLE tools.tool ADD COLUMN IF NOT EXISTS oauth_connection_id public.ulid;
ALTER TABLE tools.tool ADD COLUMN IF NOT EXISTS mcp_server_id text;

ALTER TABLE tools.mcp_server ADD COLUMN IF NOT EXISTS schema_hash text;
ALTER TABLE tools.mcp_server ADD COLUMN IF NOT EXISTS approval_status text NOT NULL DEFAULT 'approved'
  CHECK (approval_status IN ('approved', 'pending_reapproval'));
ALTER TABLE tools.mcp_server ADD COLUMN IF NOT EXISTS pinned_at timestamptz;

CREATE OR REPLACE FUNCTION tools.tool_version_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'tools.tool_version rows cannot be deleted';
  END IF;
  IF NEW.tool_id IS DISTINCT FROM OLD.tool_id
    OR NEW.user_id IS DISTINCT FROM OLD.user_id
    OR NEW.version IS DISTINCT FROM OLD.version
    OR NEW.schema IS DISTINCT FROM OLD.schema
    OR NEW.risk_classes IS DISTINCT FROM OLD.risk_classes
    OR NEW.description IS DISTINCT FROM OLD.description
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'tools.tool_version content is immutable; only status, lint_status, redteam_status may change';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS tool_version_immutable ON tools.tool_version;
CREATE TRIGGER tool_version_immutable
  BEFORE UPDATE OR DELETE ON tools.tool_version
  FOR EACH ROW EXECUTE FUNCTION tools.tool_version_immutable();
