CREATE OR REPLACE FUNCTION policy.is_exact_host(p_host text)
RETURNS boolean
LANGUAGE sql IMMUTABLE
AS $$
  SELECT p_host IS NOT NULL
    AND char_length(p_host) BETWEEN 1 AND 253
    AND p_host ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$'
$$;
ALTER FUNCTION policy.is_exact_host(text) OWNER TO policy_owner;

CREATE OR REPLACE FUNCTION policy.all_exact_hosts(p_hosts text[])
RETURNS boolean
LANGUAGE sql IMMUTABLE
AS $$
  SELECT p_hosts IS NOT NULL
    AND cardinality(p_hosts) > 0
    AND NOT EXISTS (SELECT 1 FROM unnest(p_hosts) AS h WHERE NOT coalesce(policy.is_exact_host(h), false))
$$;
ALTER FUNCTION policy.all_exact_hosts(text[]) OWNER TO policy_owner;

CREATE TABLE IF NOT EXISTS policy.destination_allow (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id public.ulid NOT NULL,
  agent_id public.ulid,
  host text NOT NULL CHECK (policy.is_exact_host(host)),
  source text NOT NULL CHECK (char_length(source) BETWEEN 1 AND 64),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS destination_allow_scope_host_idx
  ON policy.destination_allow (user_id, (coalesce(agent_id::text, '')), host);

CREATE TABLE IF NOT EXISTS policy.destination_bundle (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id public.ulid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
  hosts text[] NOT NULL CHECK (policy.all_exact_hosts(hosts)),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS destination_bundle_owner_name_idx
  ON policy.destination_bundle (user_id, name);

CREATE TABLE IF NOT EXISTS policy.run_grant (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  run_id text NOT NULL CHECK (char_length(run_id) BETWEEN 1 AND 128),
  host text CHECK (host IS NULL OR policy.is_exact_host(host)),
  tool_class text CHECK (char_length(tool_class) BETWEEN 1 AND 64),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((host IS NULL) <> (tool_class IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS run_grant_target_idx
  ON policy.run_grant (user_id, agent_id, run_id, (coalesce(host, '')), (coalesce(tool_class, '')));

ALTER TABLE policy.destination_allow OWNER TO policy_owner;
ALTER TABLE policy.destination_bundle OWNER TO policy_owner;
ALTER TABLE policy.run_grant OWNER TO policy_owner;
ALTER TABLE policy.destination_allow ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy.destination_bundle ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy.run_grant ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy.destination_allow FORCE ROW LEVEL SECURITY;
ALTER TABLE policy.destination_bundle FORCE ROW LEVEL SECURITY;
ALTER TABLE policy.run_grant FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON policy.destination_allow;
CREATE POLICY tenant_isolation ON policy.destination_allow
  USING (user_id = current_setting('app.user_id', true));
DROP POLICY IF EXISTS tenant_isolation ON policy.run_grant;
CREATE POLICY tenant_isolation ON policy.run_grant
  USING (user_id = current_setting('app.user_id', true));
DROP POLICY IF EXISTS tenant_isolation ON policy.destination_bundle;
CREATE POLICY tenant_isolation ON policy.destination_bundle
  USING (user_id = current_setting('app.user_id', true));

GRANT SELECT, DELETE ON policy.destination_allow, policy.run_grant TO registry_owner;

CREATE OR REPLACE FUNCTION registry.purge_agent(p_agent_id public.ulid, p_event_id public.ulid)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, registry, public
AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_status text;
BEGIN
  SELECT a.status INTO v_status FROM registry.agent a
  WHERE a.id = p_agent_id AND a.owner_id = v_user FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF v_status IS DISTINCT FROM 'archived' THEN RETURN 'not_archived'; END IF;
  PERFORM set_config('registry.purging_agent', p_agent_id::text, true);
  DELETE FROM registry.handle WHERE agent_id = p_agent_id AND owner_id = v_user;
  DELETE FROM registry.agent_notification_prefs WHERE agent_id = p_agent_id;
  DELETE FROM registry.deployment WHERE agent_id = p_agent_id AND owner_id = v_user;
  DELETE FROM registry.definition_eval WHERE agent_id = p_agent_id AND owner_id = v_user;
  UPDATE registry.agent_request SET created_agent_id = NULL
    WHERE created_agent_id = p_agent_id AND user_id = v_user;
  DELETE FROM registry.agent_request WHERE requested_by_agent_id = p_agent_id AND user_id = v_user;
  DELETE FROM policy."grant" WHERE agent_id = p_agent_id AND user_id = v_user;
  DELETE FROM policy.destination_allow WHERE agent_id = p_agent_id AND user_id = v_user;
  DELETE FROM policy.run_grant WHERE agent_id = p_agent_id AND user_id = v_user;
  DELETE FROM policy.policy_rule
    WHERE scope = 'agent' AND scope_ref = p_agent_id::text AND user_id = v_user
      AND created_from_approval_id IS NULL AND expires_at IS NULL
      AND ((always_ask AND mode = 'ask' AND conditions IN (
        '{"tool_ref":"files@*:delete"}'::jsonb, '{"tool_ref":"routines@*:delete"}'::jsonb))
        OR (((always_ask AND mode = 'ask') OR mode = 'deny')
          AND policy.registry_rule_tool_id(conditions)
            NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms')));
  DELETE FROM registry.agent_definition WHERE agent_id = p_agent_id;
  DELETE FROM registry.agent WHERE id = p_agent_id AND owner_id = v_user;
  PERFORM set_config('registry.purging_agent', '', true);
  INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id,
    source, trust)
  VALUES (p_event_id, p_agent_id, NULL, 'agent.deleted',
    jsonb_build_object('agent_id', p_agent_id), now(), v_user, 'agent-registry', 'system');
  RETURN 'deleted';
END
$$;
ALTER FUNCTION registry.purge_agent(public.ulid, public.ulid) OWNER TO registry_owner;
REVOKE ALL ON FUNCTION registry.purge_agent(public.ulid, public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry.purge_agent(public.ulid, public.ulid) TO registry_service;
