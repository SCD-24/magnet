-- Owning component: operational-store (schema runtime).
CREATE TABLE IF NOT EXISTS runtime.task (
  id public.ulid PRIMARY KEY,
  owner_agent_id public.ulid NOT NULL,
  parent_task_id public.ulid,
  requested_by text,
  goal text,
  status text,
  workflow_id text,
  user_id public.ulid NOT NULL,
  mode text NOT NULL CHECK (mode IN ('normal', 'proactive')),
  delegation_depth int NOT NULL
);
ALTER TABLE runtime.task OWNER TO runtime_owner;
ALTER TABLE runtime.task ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.task FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON runtime.task
  USING (user_id = current_setting('app.user_id', true));

CREATE TABLE IF NOT EXISTS runtime.checkpoint (
  task_id public.ulid NOT NULL,
  seq int NOT NULL,
  user_id public.ulid NOT NULL,
  state jsonb NOT NULL,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (task_id, seq)
);
ALTER TABLE runtime.checkpoint OWNER TO runtime_owner;
ALTER TABLE runtime.checkpoint ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.checkpoint FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON runtime.checkpoint
  USING (user_id = current_setting('app.user_id', true));

CREATE TABLE IF NOT EXISTS runtime.lease (
  resource text PRIMARY KEY,
  holder_agent_id public.ulid NOT NULL,
  task_id public.ulid,
  expires_at timestamptz,
  user_id public.ulid NOT NULL
);
ALTER TABLE runtime.lease OWNER TO runtime_owner;
ALTER TABLE runtime.lease ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.lease FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON runtime.lease
  USING (user_id = current_setting('app.user_id', true));

CREATE TABLE IF NOT EXISTS runtime.message (
  id public.ulid PRIMARY KEY,
  from_agent_id public.ulid,
  "to" text,
  task_id public.ulid,
  hop_count int,
  body jsonb,
  user_id public.ulid NOT NULL
);
ALTER TABLE runtime.message OWNER TO runtime_owner;
ALTER TABLE runtime.message ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.message FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON runtime.message
  USING (user_id = current_setting('app.user_id', true));
