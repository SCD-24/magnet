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
