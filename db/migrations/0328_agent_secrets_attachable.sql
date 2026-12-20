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
