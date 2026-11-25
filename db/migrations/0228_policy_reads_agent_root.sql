-- Owning component: operational-store (Policy Guard may read whether an agent has root; additive, idempotent).
-- Refs #900 (#804 item D). Root on the user's shared VM can run as a sibling agent, so the egress proxy
-- adds no agent-attached secrets there while any agent placed on that VM has root. The Guard answers that
-- in CheckAgentPlacement from computer.agent_settings.root_enabled. Column-level and read-only, as 0227;
-- tenant_isolation still applies because the Guard sets app.user_id before every read.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'policy_owner') THEN
    GRANT SELECT (root_enabled) ON computer.agent_settings TO policy_owner;
  END IF;
END
$$;
