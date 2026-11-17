-- Owning component: operational-store (schemas tools, runtime, policy and registry; additive, idempotent).
-- Adds `memory` as the tenth first-party tool (search what the agent remembers, older
-- conversation, shared files and its skills). It is a setup-only tool: seeded and grantable, but
-- no new-agent default, so existing agents get no grant and nothing is backfilled.
-- On a lock timeout or a deadlock error nothing has changed; run the migration again.
-- 1. Seeds `memory` as a global catalogue row and approved version 1, as 0178 does for `plan`. The
--    row must equal the `memory` entry of FIRST_PARTY_TOOL_SEEDS in
--    packages/api-contract/src/first-party-tools.ts.
-- 2. Widens the user_tool_defaults tool_id CHECK, the first-party grant and default-rule policies
--    and registry.purge_agent to name 'memory'. Each is copied from its latest definition (0178)
--    with only the tool list changed.
SET LOCAL lock_timeout = '5s';

-- 1. Seed. As 0178: the system user id is set and FORCE is lifted for the seed, then restored in
--    this same transaction.
ALTER TABLE tools.tool NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '00000000000000000000000000', true);
DROP TABLE IF EXISTS pg_temp.first_party_seed;
CREATE TEMP TABLE first_party_seed (
  tool_id text PRIMARY KEY,
  name text NOT NULL,
  description text NOT NULL,
  schema jsonb NOT NULL,
  risk_classes jsonb NOT NULL
);
INSERT INTO pg_temp.first_party_seed (tool_id, name, description, schema, risk_classes) VALUES
  (
    'memory',
    'memory',
    'Search what you remember, older conversation, shared files and your skills by meaning or keyword (search). Each result is a snippet with a reference to its source.',
    $json${"allowed_domains":["internal:memory"],"actions":{"search":{"description":"Search what you remember, older conversation, shared files and your skills by meaning or keyword. Always name the sources to search. Results from history and files count as outside content, so later changes may then need approval; results from memory and skills do not. A result is a snippet with a reference; read the source for the whole text.","destination":"internal:memory","input_schema":{"type":"object","properties":{"query":{"type":"string","minLength":1,"maxLength":500,"description":"What to look for, in plain words or keywords."},"sources":{"type":"array","minItems":1,"maxItems":4,"uniqueItems":true,"items":{"type":"string","enum":["memory","history","files","skills"]},"description":"Where to search: memory (what you remember), history (older conversation), files (shared files), skills (your skills). Name each source once."},"limit":{"type":"integer","minimum":1,"maximum":20,"description":"Most results to return. Default 8."}},"required":["query","sources"],"additionalProperties":false}}}}$json$::jsonb,
    '{"search":"read"}'::jsonb
  );

INSERT INTO tools.tool (id, owner_id, kind, name)
SELECT s.tool_id, NULL, 'builtin', s.name
FROM pg_temp.first_party_seed s
WHERE NOT EXISTS (SELECT 1 FROM tools.tool t WHERE t.id = s.tool_id)
ON CONFLICT (id) DO NOTHING;

UPDATE tools.tool t SET kind = 'builtin', name = s.name
FROM pg_temp.first_party_seed s
WHERE t.id = s.tool_id AND t.owner_id IS NULL
  AND (t.kind IS DISTINCT FROM 'builtin' OR t.name IS DISTINCT FROM s.name);

INSERT INTO tools.tool_version
  (tool_id, version, user_id, schema, risk_classes, description, lint_status, redteam_status, status)
SELECT s.tool_id, 1, NULL, s.schema, s.risk_classes, s.description, 'passed', 'passed', 'approved'
FROM pg_temp.first_party_seed s
WHERE EXISTS (SELECT 1 FROM tools.tool t WHERE t.id = s.tool_id AND t.owner_id IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM tools.tool_version v WHERE v.tool_id = s.tool_id AND v.version = 1
  )
ON CONFLICT (tool_id, version) DO NOTHING;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM tools.tool_version v
    JOIN pg_temp.first_party_seed s ON s.tool_id = v.tool_id
    WHERE v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM s.schema
        OR v.risk_classes IS DISTINCT FROM s.risk_classes
        OR v.description IS DISTINCT FROM s.description)
  ) THEN
    ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable;
    UPDATE tools.tool_version v
    SET schema = s.schema, risk_classes = s.risk_classes, description = s.description
    FROM pg_temp.first_party_seed s
    WHERE v.tool_id = s.tool_id AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM s.schema
        OR v.risk_classes IS DISTINCT FROM s.risk_classes
        OR v.description IS DISTINCT FROM s.description);
    ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable;
  END IF;
END
$$;

UPDATE tools.tool_version v
SET status = 'approved', lint_status = 'passed', redteam_status = 'passed'
FROM pg_temp.first_party_seed s
WHERE v.tool_id = s.tool_id AND v.version = 1 AND v.user_id IS NULL
  AND (v.status IS DISTINCT FROM 'approved'
    OR v.lint_status IS DISTINCT FROM 'passed'
    OR v.redteam_status IS DISTINCT FROM 'passed');

DROP TABLE pg_temp.first_party_seed;
ALTER TABLE tools.tool FORCE ROW LEVEL SECURITY;
ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '', true);

-- 2. user_tool_defaults CHECK, as 0178 section 2.
ALTER TABLE runtime.user_tool_defaults DROP CONSTRAINT IF EXISTS user_tool_defaults_tool_id_check;
ALTER TABLE runtime.user_tool_defaults ADD CONSTRAINT user_tool_defaults_tool_id_check
  CHECK (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory'));

-- Grant policies, as 0178 with 'memory' in the first-party list. ALTER POLICY keeps the names and
-- RESTRICTIVE kind.
ALTER POLICY registry_first_party_insert ON policy."grant"
  WITH CHECK (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory')
    OR policy.registry_tool_visible(tool_id, user_id))
    AND mode = 'allow' AND limits IS NULL);

ALTER POLICY registry_first_party_delete ON policy."grant"
  USING (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory')
    OR policy.registry_tool_visible(tool_id, user_id)));

-- Default-rule policies and purge, as 0178 with 'memory' in the first-party list.
ALTER POLICY registry_default_rule_insert ON policy.policy_rule
  WITH CHECK (scope = 'agent' AND scope_ref IS NOT NULL
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND ((mode = 'ask' AND always_ask AND conditions IN (
        '{"tool_ref":"files@*:delete"}'::jsonb, '{"tool_ref":"routines@*:delete"}'::jsonb,
        '{"tool_ref":"computer@*:start_program"}'::jsonb))
      OR (((mode = 'ask' AND always_ask) OR mode = 'deny')
        AND policy.registry_rule_tool_id(conditions)
          NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory')
        AND policy.registry_tool_visible(policy.registry_rule_tool_id(conditions), user_id))));

ALTER POLICY registry_default_rule_delete ON policy.policy_rule
  USING (scope = 'agent' AND scope_ref IS NOT NULL
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND ((mode = 'ask' AND always_ask AND conditions IN (
        '{"tool_ref":"files@*:delete"}'::jsonb, '{"tool_ref":"routines@*:delete"}'::jsonb,
        '{"tool_ref":"computer@*:start_program"}'::jsonb))
      OR (((mode = 'ask' AND always_ask) OR mode = 'deny')
        AND policy.registry_rule_tool_id(conditions)
          NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory')
        AND policy.registry_tool_visible(policy.registry_rule_tool_id(conditions), user_id))));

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
        '{"tool_ref":"files@*:delete"}'::jsonb, '{"tool_ref":"routines@*:delete"}'::jsonb,
        '{"tool_ref":"computer@*:start_program"}'::jsonb))
        OR (((always_ask AND mode = 'ask') OR mode = 'deny')
          AND policy.registry_rule_tool_id(conditions)
            NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory')));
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
