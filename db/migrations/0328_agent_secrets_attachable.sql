-- Owning component: operational-store (computer schema read for the secrets tool; additive, idempotent).
-- Refs #45 and #24. The egress proxy does not attach a secret that has agents ticked on the user's shared
-- computer while an agent there has root, or while root was used there since its system disk was last
-- replaced (CheckAgentPlacement `attached_secrets`, 0228 and 0229). `secrets list` said `usable_by_you: true`
-- all the same, because the agent worker's role (`agent_worker_secrets`) cannot read where an agent's
-- computer is or whether root is on (see the TODO in services/agent-worker/src/secrets/executor.ts).
-- computer.agent_secrets_attachable(p_agent) answers that one fact for the calling user's agent, with the
-- same rule as the Guard's PLACED_SQL (services/policy-guard/src/store/placement.rs):
--   true  when the agent has its own (isolated) computer: nothing else runs there;
--   true  on the shared computer while no agent of the user that is not isolated has root
--         (computer.agent_settings.root_enabled) and the shared VM is not root_tainted;
--   false otherwise, and false when no tenant is set (fail closed).
-- It returns one boolean and nothing else: no VM id, no agent id, no setting. The tenant is the session's
-- `app.user_id`, never an argument, so a caller can ask only about its own user's computers; the tables'
-- row-level security (tenant_isolation, FORCE) still applies to the function's owner.
-- SECURITY DEFINER as computer_owner (the table owner; agent_worker_secrets has no grant on computer.vm or
-- computer.agent_settings and gets none here), EXECUTE for agent_worker_secrets only, plus USAGE on the
-- schema so it can call the function. The function is STABLE, writes nothing and takes no lock.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.

CREATE OR REPLACE FUNCTION computer.agent_secrets_attachable(p_agent public.ulid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, computer, public, pg_temp
AS $$
  SELECT CASE
    WHEN coalesce(current_setting('app.user_id', true), '') = '' THEN false
    ELSE
      coalesce((SELECT s.isolated FROM computer.agent_settings s
                 WHERE s.user_id = current_setting('app.user_id', true) AND s.agent_id = p_agent), false)
      OR (
        NOT EXISTS (SELECT 1 FROM computer.vm v
                     WHERE v.user_id = current_setting('app.user_id', true)
                       AND v.kind = 'shared' AND v.root_tainted)
        AND NOT EXISTS (SELECT 1 FROM computer.agent_settings r
                         WHERE r.user_id = current_setting('app.user_id', true)
                           AND NOT r.isolated AND r.root_enabled)
      )
  END
$$;

ALTER FUNCTION computer.agent_secrets_attachable(public.ulid) OWNER TO computer_owner;
REVOKE ALL ON FUNCTION computer.agent_secrets_attachable(public.ulid) FROM PUBLIC;
GRANT USAGE ON SCHEMA computer TO agent_worker_secrets;
GRANT EXECUTE ON FUNCTION computer.agent_secrets_attachable(public.ulid) TO agent_worker_secrets;
