CREATE TABLE IF NOT EXISTS policy.agent_gate_override (
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, agent_id)
);

CREATE TABLE IF NOT EXISTS policy.user_skip_all (
  user_id public.ulid PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE policy.agent_gate_override OWNER TO policy_owner;
ALTER TABLE policy.user_skip_all OWNER TO policy_owner;
ALTER TABLE policy.agent_gate_override ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy.user_skip_all ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy.agent_gate_override FORCE ROW LEVEL SECURITY;
ALTER TABLE policy.user_skip_all FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON policy.agent_gate_override;
CREATE POLICY tenant_isolation ON policy.agent_gate_override
  USING (user_id = current_setting('app.user_id', true));
DROP POLICY IF EXISTS tenant_isolation ON policy.user_skip_all;
CREATE POLICY tenant_isolation ON policy.user_skip_all
  USING (user_id = current_setting('app.user_id', true));

CREATE OR REPLACE FUNCTION policy.purge_user_gate_switches()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, policy, public
AS $$
DECLARE
  v_previous text := current_setting('app.user_id', true);
BEGIN
  PERFORM set_config('app.user_id', OLD.id::text, true);
  DELETE FROM policy.agent_gate_override WHERE user_id = OLD.id;
  DELETE FROM policy.user_skip_all WHERE user_id = OLD.id;
  DELETE FROM policy.destination_allow WHERE user_id = OLD.id;
  DELETE FROM policy.destination_bundle WHERE user_id = OLD.id;
  DELETE FROM policy.run_grant WHERE user_id = OLD.id;
  PERFORM set_config('app.user_id', coalesce(v_previous, ''), true);
  RETURN OLD;
END
$$;
ALTER FUNCTION policy.purge_user_gate_switches() OWNER TO policy_owner;
REVOKE ALL ON FUNCTION policy.purge_user_gate_switches() FROM PUBLIC;

DROP TRIGGER IF EXISTS purge_gate_switches ON registry."user";
CREATE TRIGGER purge_gate_switches
  AFTER DELETE ON registry."user"
  FOR EACH ROW EXECUTE FUNCTION policy.purge_user_gate_switches();

GRANT SELECT, DELETE ON policy.agent_gate_override TO registry_owner;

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
  DELETE FROM policy.agent_gate_override WHERE agent_id = p_agent_id AND user_id = v_user;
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

DROP INDEX IF EXISTS policy.destination_allow_scope_host_idx;
CREATE UNIQUE INDEX IF NOT EXISTS destination_allow_scope_host_source_idx
  ON policy.destination_allow (user_id, (coalesce(agent_id::text, '')), host, source);
