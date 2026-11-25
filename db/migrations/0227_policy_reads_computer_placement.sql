-- Owning component: operational-store (Policy Guard may read where an agent's computer is; additive, idempotent).
-- Refs #900. The egress proxy takes the agent of a VM connection from a line the guest writes, so a
-- root agent on the user's shared VM can name any agent of its user and get that agent's attached
-- secrets. The Guard answers CheckAgentPlacement from the two facts that say where an agent's computer
-- is: computer.vm (which VM, of which kind, for which agent) and computer.agent_settings.isolated.
-- Read-only, as for computer.control_lock (0034) and computer.vm_program (0158): tenant_isolation still
-- applies, because the Guard sets app.user_id before every read.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'policy_owner') THEN
    GRANT USAGE ON SCHEMA computer TO policy_owner;
    GRANT SELECT (id, user_id, kind, agent_id) ON computer.vm TO policy_owner;
    GRANT SELECT (user_id, agent_id, isolated) ON computer.agent_settings TO policy_owner;
  END IF;
END
$$;
