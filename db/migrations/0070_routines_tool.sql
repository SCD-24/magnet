-- Owning component: operational-store (schemas tools, policy and registry; additive, idempotent).
-- Adds  as the fifth first-party tool:
-- 1. Seeds it as a global catalogue row and approved version 1, as 0066 does for .
--    The row equals the  entry of FIRST_PARTY_TOOL_SEEDS in
--    packages/api-contract/src/first-party-tools.ts. Existing agents are not backfilled.
-- 2. Widens every policy and the purge function that list ('web_fetch', 'web_search', 'files',
--    'computer') to also name 'routines', and admits the default always-ask rule for
--    routines@*:delete beside files@*:delete.

-- 1. Seed. See 0056 for why the system user id is set and why the immutability trigger is lifted.
-- 0056's section 2 policies admit no NULL-owner INSERT on tools.tool, and the migrator is subject to
-- FORCE ROW LEVEL SECURITY, so as in 0050 FORCE is lifted for the seed and restored in this same
-- transaction (one transaction per migration file).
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
    'routines',
    'routines',
    'The platform runs your routines unattended on a cron schedule. Use this tool to set up recurring work; never use crontab or the computer tool for that. Ask the user for their IANA timezone when you do not know it.',
    $json${"allowed_domains":["internal:routines"],"actions":{"list":{"description":"List your routines with their schedule, prompt and next fire time.","destination":"internal:routines","input_schema":{"type":"object","properties":{},"required":[],"additionalProperties":false}},"create":{"description":"Create a routine that runs a prompt on a cron schedule.","destination":"internal:routines","input_schema":{"type":"object","properties":{"name":{"type":"string","minLength":1,"maxLength":120},"cron":{"type":"string","description":"Five-field cron expression, for example 0 9 * * 1-5."},"timezone":{"type":"string","description":"IANA timezone name, for example Europe/Berlin. Ask the user when unknown."},"prompt":{"type":"string","minLength":1,"maxLength":16384,"description":"The instruction the agent receives each time the routine fires."},"enabled":{"type":"boolean","description":"Start enabled. Default true."}},"required":["name","cron","timezone","prompt"],"additionalProperties":false}},"update":{"description":"Change the name, schedule, timezone or prompt of one of your routines.","destination":"internal:routines","input_schema":{"type":"object","properties":{"routine_id":{"type":"string","description":"Id of one of your routines."},"name":{"type":"string","minLength":1,"maxLength":120},"cron":{"type":"string","description":"Five-field cron expression, for example 0 9 * * 1-5."},"timezone":{"type":"string","description":"IANA timezone name, for example Europe/Berlin. Ask the user when unknown."},"prompt":{"type":"string","minLength":1,"maxLength":16384,"description":"The instruction the agent receives each time the routine fires."}},"required":["routine_id"],"additionalProperties":false,"minProperties":2}},"pause":{"description":"Pause one of your routines so it stops firing.","destination":"internal:routines","input_schema":{"type":"object","properties":{"routine_id":{"type":"string","description":"Id of one of your routines."}},"required":["routine_id"],"additionalProperties":false}},"resume":{"description":"Resume one of your paused routines.","destination":"internal:routines","input_schema":{"type":"object","properties":{"routine_id":{"type":"string","description":"Id of one of your routines."}},"required":["routine_id"],"additionalProperties":false}},"delete":{"description":"Delete one of your routines.","destination":"internal:routines","input_schema":{"type":"object","properties":{"routine_id":{"type":"string","description":"Id of one of your routines."}},"required":["routine_id"],"additionalProperties":false}}}}$json$::jsonb,
    '{"list":"read","create":"write-reversible","update":"write-reversible","pause":"write-reversible","resume":"write-reversible","delete":"write-irreversible"}'::jsonb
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

-- 2. Policies. ALTER POLICY keeps the names and RESTRICTIVE kind set by 0056 and 0064.
ALTER POLICY registry_first_party_insert ON policy."grant"
  WITH CHECK (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines')
    OR policy.registry_tool_visible(tool_id, user_id)));

ALTER POLICY registry_first_party_delete ON policy."grant"
  USING (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines')
    OR policy.registry_tool_visible(tool_id, user_id)));

ALTER POLICY registry_default_rule_insert ON policy.policy_rule
  WITH CHECK (scope = 'agent' AND scope_ref IS NOT NULL
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND ((mode = 'ask' AND always_ask AND conditions IN (
        '{"tool_ref":"files@*:delete"}'::jsonb, '{"tool_ref":"routines@*:delete"}'::jsonb))
      OR (((mode = 'ask' AND always_ask) OR mode = 'deny')
        AND policy.registry_rule_tool_id(conditions)
          NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines')
        AND policy.registry_tool_visible(policy.registry_rule_tool_id(conditions), user_id))));

ALTER POLICY registry_default_rule_delete ON policy.policy_rule
  USING (scope = 'agent' AND scope_ref IS NOT NULL
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND ((mode = 'ask' AND always_ask AND conditions IN (
        '{"tool_ref":"files@*:delete"}'::jsonb, '{"tool_ref":"routines@*:delete"}'::jsonb))
      OR (((mode = 'ask' AND always_ask) OR mode = 'deny')
        AND policy.registry_rule_tool_id(conditions)
          NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines')
        AND policy.registry_tool_visible(policy.registry_rule_tool_id(conditions), user_id))));

-- Purge. As 0066, with 'routines' in the first-party list and its delete rule purged.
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
  DELETE FROM policy.policy_rule
    WHERE scope = 'agent' AND scope_ref = p_agent_id::text AND user_id = v_user
      AND created_from_approval_id IS NULL AND expires_at IS NULL
      AND ((always_ask AND mode = 'ask' AND conditions IN (
        '{"tool_ref":"files@*:delete"}'::jsonb, '{"tool_ref":"routines@*:delete"}'::jsonb))
        OR (((always_ask AND mode = 'ask') OR mode = 'deny')
          AND policy.registry_rule_tool_id(conditions)
            NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines')));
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
