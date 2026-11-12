-- Owning component: operational-store (sub-agents: spawned child tasks with a frozen tool ceiling,
-- and an exclusive per-tree desktop hold; additive, idempotent).
-- 1. runtime.sub_agent: one row per spawned sub-agent, tenant-isolated by user_id like
--    runtime.task (0005). runtime_service writes it; platform_api_reader reads it (as it reads
--    runtime.task, 0012). skills is the snapshot taken at spawn.
-- 2. policy.policy_decision and policy.approval carry the nullable sub_agent_id that acted.
-- 3. runtime.sub_agent_desktop_hold: at most one sub-agent per root task holds the desktop.
--    policy.claim_desktop takes it atomically; runtime_service releases it by deleting the row.
-- 4. policy.task_sub_agent, policy.running_sub_agent_count and policy.total_sub_agent_count:
--    SECURITY DEFINER lookups owned by runtime_owner, EXECUTE only for policy_owner (as
--    policy.task_principal, 0094). They filter on app.user_id themselves. The running count is
--    the rows still running under a root task; the total count is every row ever created under
--    it, whatever its status or depth.
CREATE TABLE IF NOT EXISTS runtime.sub_agent (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  parent_task_id public.ulid NOT NULL,
  root_task_id public.ulid NOT NULL,
  child_task_id public.ulid NOT NULL,
  parent_sub_agent_id public.ulid,
  depth int NOT NULL CHECK (depth >= 1),
  name text NOT NULL,
  brief text NOT NULL,
  tools_ceiling jsonb NOT NULL,
  skills jsonb NOT NULL DEFAULT '[]'::jsonb,
  isolation text NOT NULL DEFAULT 'none' CHECK (isolation IN ('none', 'workspace')),
  workspace_path text,
  workspace_changed boolean,
  status text NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'timed_out', 'cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz
);
ALTER TABLE runtime.sub_agent OWNER TO runtime_owner;
ALTER TABLE runtime.sub_agent ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.sub_agent FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.sub_agent;
CREATE POLICY tenant_isolation ON runtime.sub_agent
  USING (user_id = current_setting('app.user_id', true));
CREATE INDEX IF NOT EXISTS sub_agent_parent_task_idx ON runtime.sub_agent (parent_task_id);
CREATE INDEX IF NOT EXISTS sub_agent_child_task_idx ON runtime.sub_agent (child_task_id);
CREATE INDEX IF NOT EXISTS sub_agent_root_status_idx ON runtime.sub_agent (root_task_id, status);
GRANT SELECT, INSERT, UPDATE, DELETE ON runtime.sub_agent TO runtime_service;
GRANT SELECT ON runtime.sub_agent TO platform_api_reader;

ALTER TABLE policy.policy_decision ADD COLUMN IF NOT EXISTS sub_agent_id public.ulid;
ALTER TABLE policy.approval ADD COLUMN IF NOT EXISTS sub_agent_id public.ulid;
-- platform-api lists approvals with the sub-agent that asked; its reader role has column grants only.
GRANT SELECT (sub_agent_id) ON policy.approval TO platform_api_reader;

CREATE TABLE IF NOT EXISTS runtime.sub_agent_desktop_hold (
  root_task_id public.ulid PRIMARY KEY,
  sub_agent_id public.ulid NOT NULL,
  user_id public.ulid NOT NULL
);
ALTER TABLE runtime.sub_agent_desktop_hold OWNER TO runtime_owner;
ALTER TABLE runtime.sub_agent_desktop_hold ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.sub_agent_desktop_hold FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.sub_agent_desktop_hold;
CREATE POLICY tenant_isolation ON runtime.sub_agent_desktop_hold
  USING (user_id = current_setting('app.user_id', true));
GRANT SELECT, DELETE ON runtime.sub_agent_desktop_hold TO runtime_service;

DROP FUNCTION IF EXISTS policy.claim_desktop(public.ulid, public.ulid);
CREATE FUNCTION policy.claim_desktop(p_root_task_id public.ulid, p_sub_agent_id public.ulid)
RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, runtime
AS $$
BEGIN
  INSERT INTO runtime.sub_agent_desktop_hold (root_task_id, sub_agent_id, user_id)
  VALUES (p_root_task_id, p_sub_agent_id, current_setting('app.user_id', true))
  ON CONFLICT (root_task_id) DO NOTHING;
  RETURN EXISTS (
    SELECT 1 FROM runtime.sub_agent_desktop_hold h
    WHERE h.root_task_id = p_root_task_id
      AND h.sub_agent_id = p_sub_agent_id
      AND h.user_id = current_setting('app.user_id', true)
  );
END
$$;

DROP FUNCTION IF EXISTS policy.task_sub_agent(public.ulid);
CREATE FUNCTION policy.task_sub_agent(p_task_id public.ulid)
RETURNS TABLE (
  sub_agent_id public.ulid,
  agent_id public.ulid,
  depth int,
  root_task_id public.ulid,
  tools_ceiling jsonb,
  skills jsonb
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime
AS $$
  SELECT s.id, s.agent_id, s.depth, s.root_task_id, s.tools_ceiling, s.skills
  FROM runtime.sub_agent s
  WHERE s.child_task_id = p_task_id
    AND s.user_id = current_setting('app.user_id', true)
$$;

DROP FUNCTION IF EXISTS policy.running_sub_agent_count(public.ulid);
CREATE FUNCTION policy.running_sub_agent_count(p_root_task_id public.ulid)
RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime
AS $$
  SELECT count(*)::integer FROM runtime.sub_agent s
  WHERE s.root_task_id = p_root_task_id
    AND s.status = 'running'
    AND s.user_id = current_setting('app.user_id', true)
$$;

DROP FUNCTION IF EXISTS policy.total_sub_agent_count(public.ulid);
CREATE FUNCTION policy.total_sub_agent_count(p_root_task_id public.ulid)
RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime
AS $$
  SELECT count(*)::integer FROM runtime.sub_agent s
  WHERE s.root_task_id = p_root_task_id
    AND s.user_id = current_setting('app.user_id', true)
$$;

GRANT CREATE ON SCHEMA policy TO runtime_owner;
ALTER FUNCTION policy.claim_desktop(public.ulid, public.ulid) OWNER TO runtime_owner;
ALTER FUNCTION policy.task_sub_agent(public.ulid) OWNER TO runtime_owner;
ALTER FUNCTION policy.running_sub_agent_count(public.ulid) OWNER TO runtime_owner;
ALTER FUNCTION policy.total_sub_agent_count(public.ulid) OWNER TO runtime_owner;
REVOKE CREATE ON SCHEMA policy FROM runtime_owner;
REVOKE EXECUTE ON FUNCTION policy.claim_desktop(public.ulid, public.ulid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION policy.task_sub_agent(public.ulid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION policy.running_sub_agent_count(public.ulid) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION policy.total_sub_agent_count(public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.claim_desktop(public.ulid, public.ulid) TO policy_owner;
GRANT EXECUTE ON FUNCTION policy.task_sub_agent(public.ulid) TO policy_owner;
GRANT EXECUTE ON FUNCTION policy.running_sub_agent_count(public.ulid) TO policy_owner;
GRANT EXECUTE ON FUNCTION policy.total_sub_agent_count(public.ulid) TO policy_owner;
