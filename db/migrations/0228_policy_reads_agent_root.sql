DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'policy_owner') THEN
    GRANT SELECT (root_enabled) ON computer.agent_settings TO policy_owner;
  END IF;
END
$$;
