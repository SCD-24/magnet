-- Owning component: policy-engine (Policy Guard may read which agents a user secret is attached to; additive, idempotent).
-- Refs #45. `secrets@1:send` (path 1) makes the Guard decide, from the database, whether the calling
-- agent may use a user secret: the secret must exist for the task's user, be `set`, list the agent (or
-- list none, which still means all agents until P10), and the call's URL must sit on the secret's host
-- and under one of its path prefixes. The Guard never sees a value: no column that holds one is
-- granted. `runtime.user_secret` holds no value at all (the value is in Vault), but the grant stays
-- column-level so a later column cannot become readable by accident. Read-only, as for
-- computer.vm (0227). tenant_isolation still applies, because the Guard sets app.user_id before every
-- read; USAGE on schema runtime is already granted to policy_owner (0085).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'policy_owner') THEN
    GRANT USAGE ON SCHEMA runtime TO policy_owner;
    GRANT SELECT (user_id, name, host, status, path_prefixes, agent_ids)
      ON runtime.user_secret TO policy_owner;
  END IF;
END
$$;
