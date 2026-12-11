-- Owning component: operational-store (computer schema read for the Settings secrets page; additive, idempotent).
-- Refs #125 and #24. GET /v1/secrets/where must say, per secret, on which computer each ticked agent
-- works and whether the egress proxy withholds the secret on the shared one. The Guard decides that
-- with PLACED_SQL (services/policy-guard/src/store/placement.rs) and 0328 repeats the rule for one agent
-- for the agent worker. The web tier (platform_api_secrets) can read neither computer.vm nor
-- computer.agent_settings, and root_tainted is in no API. computer.secrets_placement() gives it exactly
-- the facts that rule reads, for the calling user only, as one row:
--   shared_vm       the id of the user's shared VM, or null when it has none yet;
--   root_now        a settings row of the user that is not isolated has root_enabled (the rule of
--                   0328 and PLACED_SQL);
--   root_before     computer.vm.root_tainted of the shared VM (false when it has none);
--   isolated_agents ids of agents with isolated = true, the ones with their own computer; every other
--                   agent is on the shared one (an agent with no settings row too, the
--                   coalesce(isolated, false) of 0328).
-- The caller's tenant is the session's `app.user_id`, never an argument; without one the function
-- returns no row (fail closed: the caller must treat no row as "cannot tell"). Row-level security
-- (tenant_isolation, FORCE) still applies to the function's owner and every read also filters by that
-- tenant. It returns no setting value, no other user's id and no secret.
-- SECURITY DEFINER as computer_owner (the table owner; platform_api_secrets has no grant on
-- computer.vm or computer.agent_settings and gets none here), EXECUTE for platform_api_secrets only,
-- plus USAGE on the schema so it can call the function. STABLE, writes nothing, takes no lock.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.

CREATE OR REPLACE FUNCTION computer.secrets_placement()
RETURNS TABLE (shared_vm public.ulid, root_now boolean, root_before boolean, isolated_agents text[])
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, computer, public, pg_temp
AS $$
  SELECT
    (SELECT v.id FROM computer.vm v
      WHERE v.user_id = current_setting('app.user_id', true) AND v.kind = 'shared'
      LIMIT 1),
    EXISTS (SELECT 1 FROM computer.agent_settings r
             WHERE r.user_id = current_setting('app.user_id', true)
               AND NOT r.isolated AND r.root_enabled),
    EXISTS (SELECT 1 FROM computer.vm t
             WHERE t.user_id = current_setting('app.user_id', true)
               AND t.kind = 'shared' AND t.root_tainted),
    coalesce((SELECT array_agg(s.agent_id::text ORDER BY s.agent_id)
                FROM computer.agent_settings s
               WHERE s.user_id = current_setting('app.user_id', true) AND s.isolated),
             ARRAY[]::text[])
  WHERE coalesce(current_setting('app.user_id', true), '') <> ''
$$;

ALTER FUNCTION computer.secrets_placement() OWNER TO computer_owner;
REVOKE ALL ON FUNCTION computer.secrets_placement() FROM PUBLIC;
GRANT USAGE ON SCHEMA computer TO platform_api_secrets;
GRANT EXECUTE ON FUNCTION computer.secrets_placement() TO platform_api_secrets;
