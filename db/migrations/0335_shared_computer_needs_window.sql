-- Owning component: operational-store (computer schema read for the secrets tool and the Settings secrets page; idempotent).
-- Refs #45 and #24. One rule for every shared computer: an agent-ticked secret is never attached
-- directly on the user's shared computer, whether or not root is on there. Other agents' processes
-- run on it, so the agent line proves nothing, and the secret works only while a secret window is
-- open (`exec` with `with_secret`, or `secrets send`). Root, or root used since the system disk was
-- last replaced, now decides only whether the warning "another agent with root here can use this
-- while it is open" is shown. An agent with its own (isolated) computer is unchanged: nothing else
-- runs there, so its secrets are attached.
-- The Guard's PLACED_SQL (services/policy-guard/src/store/placement.rs) is the reference; the shared
-- cases in services/policy-guard/testdata/attached-secrets-vectors.json pin both it and these two
-- functions. Both are replaced here with the same signature, SECURITY DEFINER, search_path, owner and
-- grants as 0328 and 0332, so nothing is granted or revoked and a second run changes nothing:
--   computer.agent_secrets_attachable(p_agent)  now true only for an agent whose settings say isolated
--                                               (0328: also true on a calm shared computer); false with
--                                               no tenant set (fail closed).
--   computer.secrets_placement()                unchanged. It still returns the root facts (`root_now`,
--                                               `root_before`) for the warning, `shared_vm` and
--                                               `isolated_agents`; the web tier now reads them as
--                                               warning-only, never as the reason a secret is withheld.
--                                               It is replaced only so this migration owns the comment
--                                               of the rule and the two functions cannot drift apart.
-- The agent-isolated test reads computer.agent_settings only (no computer.vm): the Guard reads the VM
-- kind, and an agent's settings say `isolated` exactly when the Computer Runtime gives it its own VM.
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
  END
$$;

ALTER FUNCTION computer.agent_secrets_attachable(public.ulid) OWNER TO computer_owner;
REVOKE ALL ON FUNCTION computer.agent_secrets_attachable(public.ulid) FROM PUBLIC;
GRANT USAGE ON SCHEMA computer TO agent_worker_secrets;
GRANT EXECUTE ON FUNCTION computer.agent_secrets_attachable(public.ulid) TO agent_worker_secrets;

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
