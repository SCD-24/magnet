-- Owning component: operational-store (schema policy).
CREATE TABLE IF NOT EXISTS policy."grant" (
  agent_id public.ulid NOT NULL,
  tool_id text,
  mode text NOT NULL CHECK (mode IN ('allow', 'approve', 'deny')),
  limits jsonb,
  user_id public.ulid NOT NULL
);
ALTER TABLE policy."grant" OWNER TO policy_owner;
ALTER TABLE policy."grant" ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy."grant" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy."grant"
  USING (user_id = current_setting('app.user_id', true));

CREATE TABLE IF NOT EXISTS policy.policy_rule (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  scope text NOT NULL CHECK (scope IN ('user', 'agent', 'tool')),
  scope_ref text,
  conditions jsonb NOT NULL,
  mode text NOT NULL CHECK (mode IN ('allow', 'ask', 'deny')),
  always_ask boolean NOT NULL,
  expires_at timestamptz,
  created_from_approval_id public.ulid
);
ALTER TABLE policy.policy_rule OWNER TO policy_owner;
ALTER TABLE policy.policy_rule ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy.policy_rule FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy.policy_rule
  USING (user_id = current_setting('app.user_id', true));

CREATE TABLE IF NOT EXISTS policy.policy_decision (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  task_id public.ulid NOT NULL,
  action_hash bytea NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('allow', 'ask', 'block')),
  stage text NOT NULL,
  reason text NOT NULL,
  decided_at timestamptz NOT NULL
);
ALTER TABLE policy.policy_decision OWNER TO policy_owner;
ALTER TABLE policy.policy_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy.policy_decision FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy.policy_decision
  USING (user_id = current_setting('app.user_id', true));

CREATE TABLE IF NOT EXISTS policy.approval (
  id public.ulid PRIMARY KEY,
  task_id public.ulid,
  agent_id public.ulid,
  action jsonb,
  status text,
  expires_at timestamptz,
  user_id public.ulid NOT NULL,
  action_hash bytea NOT NULL,
  risk_class text NOT NULL,
  decided_by text
);
ALTER TABLE policy.approval OWNER TO policy_owner;
ALTER TABLE policy.approval ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy.approval FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy.approval
  USING (user_id = current_setting('app.user_id', true));

CREATE TABLE IF NOT EXISTS policy.execution_token (
  jti public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  action_hash bytea NOT NULL,
  destination text NOT NULL,
  credential_handle text,
  expires_at timestamptz NOT NULL,
  used_at timestamptz
);
ALTER TABLE policy.execution_token OWNER TO policy_owner;
ALTER TABLE policy.execution_token ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy.execution_token FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy.execution_token
  USING (user_id = current_setting('app.user_id', true));
