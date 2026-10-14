-- Owning component: operational-store (schema registry).
CREATE TABLE IF NOT EXISTS registry."user" (
  id public.ulid PRIMARY KEY,
  username text NOT NULL UNIQUE,
  profile jsonb,
  default_agent_id public.ulid,
  plan text
);
ALTER TABLE registry."user" OWNER TO registry_owner;
ALTER TABLE registry."user" ENABLE ROW LEVEL SECURITY;
ALTER TABLE registry."user" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON registry."user"
  USING (id = current_setting('app.user_id', true));

CREATE TABLE IF NOT EXISTS registry.agent (
  id public.ulid PRIMARY KEY,
  owner_id public.ulid NOT NULL REFERENCES registry."user" (id),
  handle text UNIQUE,
  active_definition_version int,
  vm_id text,
  status text
);
ALTER TABLE registry.agent OWNER TO registry_owner;
ALTER TABLE registry.agent ENABLE ROW LEVEL SECURITY;
ALTER TABLE registry.agent FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON registry.agent
  USING (owner_id = current_setting('app.user_id', true));

CREATE TABLE IF NOT EXISTS registry.agent_definition (
  agent_id public.ulid NOT NULL REFERENCES registry.agent (id),
  version int NOT NULL,
  spec jsonb NOT NULL,
  created_at timestamptz,
  created_by text,
  PRIMARY KEY (agent_id, version)
);
ALTER TABLE registry.agent_definition OWNER TO registry_owner;
ALTER TABLE registry.agent_definition ENABLE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition FORCE ROW LEVEL SECURITY;
-- Tenant is derived through the owning agent's owner_id.
CREATE POLICY tenant_isolation ON registry.agent_definition
  USING (EXISTS (
    SELECT 1 FROM registry.agent a
    WHERE a.id = agent_definition.agent_id
      AND a.owner_id = current_setting('app.user_id', true)
  ));

CREATE TABLE IF NOT EXISTS registry.agent_request (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL REFERENCES registry."user" (id),
  requested_by_agent_id public.ulid NOT NULL REFERENCES registry.agent (id),
  proposed_spec jsonb NOT NULL,
  reason text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  created_agent_id public.ulid REFERENCES registry.agent (id)
);
ALTER TABLE registry.agent_request OWNER TO registry_owner;
ALTER TABLE registry.agent_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_request FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON registry.agent_request
  USING (user_id = current_setting('app.user_id', true));
