DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'policy_owner') THEN
    GRANT USAGE ON SCHEMA runtime TO policy_owner;
    GRANT SELECT (user_id, name, host, status, path_prefixes, agent_ids)
      ON runtime.user_secret TO policy_owner;
  END IF;
END
$$;
