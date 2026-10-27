-- Owning component: operational-store (schemas tools and policy; additive, idempotent; issue #336).
-- The Policy Guard allows a tool only when the agent has a policy."grant" for it, and 0056 let the
-- Agent Registry write grants for the three first-party tools only, so every user-registered or
-- MCP tool was blocked. This migration:
-- 1. Adds two helper functions the registry_service policies use: the tool id of a registry rule's
--    conditions, and whether a tools.tool row is visible to a user (global catalogue row, or owned
--    by that user; ownership is tools.tool.owner_id, not tool_version.user_id, because a tenant can
--    insert a version row for another tenant's tool id).
-- 2. Lets the registry insert and delete grants for any visible tool (the first-party ids stay
--    admitted). A NULL tool_id grant is an allow-all wildcard in the guard and stays refused.
-- 3. Lets the registry insert and delete per-action rules for a visible non-first-party tool:
--    scope 'agent', conditions exactly {"tool_ref":"<tool_id>@*:<action>"}, mode 'ask' with
--    always_ask or mode 'deny', no approval, no expiry. For first-party tools only the 0056
--    files@*:delete rule stays admitted.
-- 4. Gives registry_service read access to the catalogue columns it needs to pick defaults.
-- 5. Keeps one grant per (user, agent, tool) for every non-NULL tool id (grant_tool_key).
-- 6. Backfills the allow grant and the default ask rules for allowlisted non-first-party tools.
-- 7. Extends the SECURITY DEFINER purge to delete the new rule shape with the agent.

-- 1. Helpers. Plain (SECURITY INVOKER) functions: they run with the caller's privileges and RLS.
CREATE OR REPLACE FUNCTION policy.registry_rule_tool_id(p_conditions jsonb)
RETURNS text
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog
AS $$
  SELECT CASE
    WHEN jsonb_typeof(p_conditions) IS DISTINCT FROM 'object' THEN NULL
    WHEN (p_conditions - 'tool_ref') <> '{}'::jsonb THEN NULL
    WHEN jsonb_typeof(p_conditions -> 'tool_ref') IS DISTINCT FROM 'string' THEN NULL
    ELSE substring(p_conditions ->> 'tool_ref' FROM '^([^@*:]+)@\*:[^@*:]+$')
  END
$$;

CREATE OR REPLACE FUNCTION policy.registry_tool_visible(p_tool_id text, p_user_id text)
RETURNS boolean
LANGUAGE sql STABLE
SET search_path = pg_catalog
AS $$
  SELECT EXISTS (
    SELECT 1 FROM tools.tool t
     WHERE t.id = p_tool_id AND (t.owner_id IS NULL OR t.owner_id::text = p_user_id)
  )
$$;

REVOKE ALL ON FUNCTION policy.registry_rule_tool_id(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION policy.registry_tool_visible(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION policy.registry_rule_tool_id(jsonb) TO registry_service, registry_owner;
GRANT EXECUTE ON FUNCTION policy.registry_tool_visible(text, text) TO registry_service;

-- 4. Catalogue read access, column-level. tenant_isolation still limits rows to global ones and
--    the caller's own; user_id is readable so the registry's queries can state that tenant
--    predicate explicitly too.
GRANT USAGE ON SCHEMA tools TO registry_service;
GRANT SELECT (id, owner_id) ON tools.tool TO registry_service;
GRANT SELECT (tool_id, version, user_id, risk_classes, status) ON tools.tool_version
  TO registry_service;

-- 2. Grants. The 0056 RESTRICTIVE policies keep their names; only their expressions widen. The
--    first-party ids stay literal so a first-party grant does not depend on its catalogue row.
ALTER POLICY registry_first_party_insert ON policy."grant"
  WITH CHECK (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files')
    OR policy.registry_tool_visible(tool_id, user_id)));

ALTER POLICY registry_first_party_delete ON policy."grant"
  USING (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files')
    OR policy.registry_tool_visible(tool_id, user_id)));

-- 3. Rules. The first branch is the 0056 default files@*:delete shape, unchanged; the second is
--    the per-action rule for a visible tool that is not first-party.
ALTER POLICY registry_default_rule_insert ON policy.policy_rule
  WITH CHECK (scope = 'agent' AND scope_ref IS NOT NULL
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND ((mode = 'ask' AND always_ask AND conditions = '{"tool_ref":"files@*:delete"}'::jsonb)
      OR (((mode = 'ask' AND always_ask) OR mode = 'deny')
        AND policy.registry_rule_tool_id(conditions) NOT IN ('web_fetch', 'web_search', 'files')
        AND policy.registry_tool_visible(policy.registry_rule_tool_id(conditions), user_id))));

ALTER POLICY registry_default_rule_delete ON policy.policy_rule
  USING (scope = 'agent' AND scope_ref IS NOT NULL
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND ((mode = 'ask' AND always_ask AND conditions = '{"tool_ref":"files@*:delete"}'::jsonb)
      OR (((mode = 'ask' AND always_ask) OR mode = 'deny')
        AND policy.registry_rule_tool_id(conditions) NOT IN ('web_fetch', 'web_search', 'files')
        AND policy.registry_tool_visible(policy.registry_rule_tool_id(conditions), user_id))));

-- 5. One grant per (user, agent, tool) for every non-NULL tool id. Duplicates left before this
--    index are removed first, keeping the most restrictive mode (deny, then approve, then allow),
--    as 0056 did for first-party ids. grant_first_party_key (0056) stays; it is now redundant.
DELETE FROM policy."grant" g
USING (
  SELECT ctid AS row_id,
         row_number() OVER (
           PARTITION BY user_id, agent_id, tool_id
           ORDER BY CASE mode WHEN 'deny' THEN 0 WHEN 'approve' THEN 1 ELSE 2 END, ctid
         ) AS rn
    FROM policy."grant"
   WHERE tool_id IS NOT NULL
) d
WHERE g.ctid = d.row_id AND d.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS grant_tool_key
  ON policy."grant" (user_id, agent_id, tool_id)
  WHERE tool_id IS NOT NULL;

-- 6. Backfill. For each agent's active definition and each allowlisted tool that is not
--    first-party (0056 covers those) and is visible to the agent's owner: an allow grant, and,
--    only when that grant is inserted now, an always-ask rule per allowlisted action whose risk
--    class in the allowlisted version is not 'read' (an unknown class or version counts as not
--    read). A re-run inserts no grant, so it inserts no rule either. As in 0050 and 0054, FORCE
--    RLS is lifted only for the backfill (the migrator has no app.user_id) and restored in this
--    same transaction.
CREATE OR REPLACE FUNCTION pg_temp.backfill_ulid() RETURNS text
LANGUAGE plpgsql VOLATILE
AS $$
DECLARE
  alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  ms bigint := floor(extract(epoch FROM clock_timestamp()) * 1000);
  v_id text := '';
BEGIN
  FOR i IN 1..10 LOOP
    v_id := substr(alphabet, (ms % 32)::int + 1, 1) || v_id;
    ms := ms / 32;
  END LOOP;
  FOR i IN 1..16 LOOP
    v_id := v_id || substr(alphabet, floor(random() * 32)::int + 1, 1);
  END LOOP;
  RETURN v_id;
END
$$;

ALTER TABLE registry.agent NO FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tools.tool NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY;
ALTER TABLE policy."grant" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE policy.policy_rule NO FORCE ROW LEVEL SECURITY;

DROP TABLE IF EXISTS pg_temp.tool_grant_backfill;
CREATE TEMP TABLE tool_grant_backfill AS
SELECT DISTINCT a.owner_id AS user_id, a.id AS agent_id, e ->> 'tool_id' AS tool_id, act.action,
       COALESCE(v.risk_classes ->> act.action, '') = 'read' AS is_read
  FROM registry.agent a
  JOIN registry.agent_definition d
    ON d.agent_id = a.id AND d.version = a.active_definition_version
 CROSS JOIN LATERAL jsonb_array_elements(
   CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
        ELSE '[]'::jsonb END) AS e
 CROSS JOIN LATERAL jsonb_array_elements_text(
   CASE WHEN jsonb_typeof(e -> 'actions') = 'array' THEN e -> 'actions'
        ELSE '[]'::jsonb END) AS act(action)
  JOIN tools.tool t
    ON t.id = e ->> 'tool_id' AND (t.owner_id IS NULL OR t.owner_id = a.owner_id)
  LEFT JOIN tools.tool_version v
    ON v.tool_id = t.id AND (v.user_id IS NULL OR v.user_id = a.owner_id)
   AND e ->> 'version' ~ '^[0-9]{1,9}$' AND v.version = (e ->> 'version')::int
 WHERE t.id NOT IN ('web_fetch', 'web_search', 'files');

WITH inserted AS (
  INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id)
  SELECT DISTINCT b.agent_id, b.tool_id, 'allow', b.user_id FROM pg_temp.tool_grant_backfill b
  ON CONFLICT DO NOTHING
  RETURNING agent_id, tool_id, user_id
)
INSERT INTO policy.policy_rule (id, user_id, scope, scope_ref, conditions, mode, always_ask)
SELECT pg_temp.backfill_ulid(), b.user_id, 'agent', b.agent_id,
       jsonb_build_object('tool_ref', b.tool_id || '@*:' || b.action), 'ask', true
  FROM pg_temp.tool_grant_backfill b
  JOIN inserted i
    ON i.agent_id = b.agent_id AND i.tool_id = b.tool_id AND i.user_id = b.user_id
 WHERE NOT b.is_read
   AND policy.registry_rule_tool_id(jsonb_build_object('tool_ref', b.tool_id || '@*:' || b.action))
     IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM policy.policy_rule r
      WHERE r.user_id = b.user_id AND r.scope = 'agent' AND r.scope_ref = b.agent_id
        AND r.conditions = jsonb_build_object('tool_ref', b.tool_id || '@*:' || b.action));

DROP TABLE pg_temp.tool_grant_backfill;
DROP FUNCTION pg_temp.backfill_ulid();

ALTER TABLE policy.policy_rule FORCE ROW LEVEL SECURITY;
ALTER TABLE policy."grant" FORCE ROW LEVEL SECURITY;
ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY;
ALTER TABLE tools.tool FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent FORCE ROW LEVEL SECURITY;

-- 7. Purge. As 0056, plus the per-action rules of the shape in section 3 (any tool, visible or
--    not: the agent is gone). Rules converted from approvals and other user rules are kept.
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
      AND ((always_ask AND mode = 'ask' AND conditions = '{"tool_ref":"files@*:delete"}'::jsonb)
        OR (((always_ask AND mode = 'ask') OR mode = 'deny')
          AND policy.registry_rule_tool_id(conditions)
            NOT IN ('web_fetch', 'web_search', 'files')));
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
