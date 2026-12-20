DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'policy_owner') THEN
    GRANT USAGE ON SCHEMA computer TO policy_owner;
    GRANT SELECT (id, user_id, kind, agent_id) ON computer.vm TO policy_owner;
    GRANT SELECT (user_id, agent_id, isolated) ON computer.agent_settings TO policy_owner;
  END IF;
END
$$;
