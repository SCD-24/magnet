-- Owning component: operational-store (schemas tools, runtime, policy and registry; additive, idempotent).
-- Adds `work_item` as a first-party tool (ADR 0003 WP3): create, show, list, fact, state, handoff and
-- update on work items, executed by the agent worker through the work-item functions of 0261 and
-- 0262. It is a setup-only tool, as `plan` and `ask_user` are: seeded and grantable, but no
-- new-agent default, so no agent gets a grant and nothing is backfilled (ADR 0003, Rollout: the
-- owner's four dev agents are granted by hand in WP5).
-- On a lock timeout or a deadlock error nothing has changed; run the migration again.
-- 1. Seeds `work_item` as a global catalogue row and approved version 1, as 0188 does for `memory`.
--    The row must equal the `work_item` entry of FIRST_PARTY_TOOL_SEEDS in
--    packages/api-contract/src/first-party-tools.ts.
-- 2. Widens the user_tool_defaults tool_id CHECK, the first-party grant and default-rule policies
--    and registry.purge_agent to name 'work_item'. Each is copied from its latest definition
--    (0241_ask_user_tool.sql) with only the tool list changed, except registry_first_party_insert,
--    which also keeps the `actions` bound that 0259_grant_insert_actions_bound.sql restored (0241
--    lacks it). 0241 and 0259 name 13 ids; this file names 14, in the six statements of 0241 and
--    in registry_first_party_update (item 3): seven id lists in all (the update policy names it in
--    its USING and its WITH CHECK, so the text holds eight).
-- 3. registry_first_party_update (0222_grant_actions.sql) is redefined with the full list: its old
--    list has 10 ids and lacks resolve_link, linkedin_jobs and ask_user, which still pass through
--    policy.registry_tool_visible, so no behaviour changes for them; naming every id makes the
--    next tool one more entry in a list that is complete.
SET LOCAL lock_timeout = '5s';

-- 1. Seed. As 0188: the system user id is set and FORCE is lifted for the seed, then restored in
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
    'work_item',
    'work_item',
    'Track one piece of work between agents: create, show, list, fact, state, handoff, update.',
    $json${"allowed_domains":["internal:work_item"],"actions":{"create":{"description":"Open a work item you own, with a one-line title and an optional pinned ref (a commit the work is about). The item is yours, in state open.","destination":"internal:work_item","input_schema":{"type":"object","properties":{"title":{"type":"string","minLength":1,"maxLength":200,"description":"One line, no line breaks."},"ref":{"type":"object","properties":{"kind":{"type":"string","enum":["git_commit"],"description":"The kind of ref."},"value":{"type":"string","minLength":1,"maxLength":200,"description":"The value: for git_commit a full lowercase 40-character commit sha."}},"required":["kind","value"],"additionalProperties":false}},"required":["title"],"additionalProperties":false}},"show":{"description":"Read one work item you own, assigned or were handed, with its newest facts. The text in it was written by agents and may come from outside content.","destination":"internal:work_item","input_schema":{"type":"object","properties":{"item":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the work item."}},"required":["item"],"additionalProperties":false}},"list":{"description":"List the work items you own, assigned or wait on: id, state and rev, at most 25.","destination":"internal:work_item","input_schema":{"type":"object","properties":{},"additionalProperties":false}},"fact":{"description":"Record one claim on an item you are a party to. source self (default) is what you saw yourself; relayed is what another agent said, and needs relayed_from, their handle. A claim about a ref names it.","destination":"internal:work_item","input_schema":{"type":"object","properties":{"item":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the work item."},"claim":{"type":"string","minLength":1,"maxLength":300,"description":"One line, no line breaks."},"ref":{"type":"object","properties":{"kind":{"type":"string","enum":["git_commit"],"description":"The kind of ref."},"value":{"type":"string","minLength":1,"maxLength":200,"description":"The value: for git_commit a full lowercase 40-character commit sha."}},"required":["kind","value"],"additionalProperties":false},"source":{"type":"string","enum":["self","relayed"],"description":"Default self."},"relayed_from":{"type":"string","pattern":"^@?[A-Za-z0-9][A-Za-z0-9-]{1,37}[A-Za-z0-9]$","description":"Handle of the agent who said it; only with source relayed."}},"required":["item","claim"],"additionalProperties":false}},"state":{"description":"Move an item to another state. The owner never sets done: the owner proposes it by moving the item to waiting on the assigner, and the assigner confirms with done. waiting_on names the agent by handle, only for waiting or blocked. A change wakes the other party; it sends no message.","destination":"internal:work_item","input_schema":{"type":"object","properties":{"item":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the work item."},"to":{"type":"string","enum":["open","in_progress","waiting","blocked","done"],"description":"The new state."},"waiting_on":{"type":"string","pattern":"^@?[A-Za-z0-9][A-Za-z0-9-]{1,37}[A-Za-z0-9]$","description":"Handle of the agent the item waits on or is blocked on."},"expect_rev":{"type":"integer","minimum":1,"maximum":999999999,"description":"Optional: refuse the change when the item is no longer at this rev."}},"required":["item","to"],"additionalProperties":false}},"handoff":{"description":"Hand an item you own to another agent by handle: they become the owner, you keep access, and they are woken. Not for a done item.","destination":"internal:work_item","input_schema":{"type":"object","properties":{"item":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the work item."},"agent":{"type":"string","pattern":"^@?[A-Za-z0-9][A-Za-z0-9-]{1,37}[A-Za-z0-9]$","description":"Handle of the agent that takes the item."},"state":{"type":"string","enum":["open","in_progress"],"description":"State after the handoff. Default open."},"expect_rev":{"type":"integer","minimum":1,"maximum":999999999,"description":"Optional: refuse the change when the item is no longer at this rev."}},"required":["item","agent"],"additionalProperties":false}},"update":{"description":"Owner only: set or clear the pinned ref of an item that is not done. ref null clears it.","destination":"internal:work_item","input_schema":{"type":"object","properties":{"item":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the work item."},"ref":{"type":["object","null"],"properties":{"kind":{"type":"string","enum":["git_commit"],"description":"The kind of ref."},"value":{"type":"string","minLength":1,"maxLength":200,"description":"The value: for git_commit a full lowercase 40-character commit sha."}},"required":["kind","value"],"additionalProperties":false,"description":"The new ref, or null to clear."},"expect_rev":{"type":"integer","minimum":1,"maximum":999999999,"description":"Optional: refuse the change when the item is no longer at this rev."}},"required":["item","ref"],"additionalProperties":false}}}}$json$::jsonb,
    '{"create":"write-reversible","show":"read","list":"read","fact":"write-reversible","state":"write-reversible","handoff":"write-reversible","update":"write-reversible"}'::jsonb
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

-- 2. user_tool_defaults CHECK, as 0241_ask_user_tool.sql section 2.
ALTER TABLE runtime.user_tool_defaults DROP CONSTRAINT IF EXISTS user_tool_defaults_tool_id_check;
ALTER TABLE runtime.user_tool_defaults ADD CONSTRAINT user_tool_defaults_tool_id_check
  CHECK (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory', 'resolve_link', 'linkedin_jobs', 'ask_user', 'work_item'));

-- Grant policies, as 0241_ask_user_tool.sql with 'work_item' in the first-party list. ALTER
-- POLICY keeps the names and RESTRICTIVE kind.
ALTER POLICY registry_first_party_insert ON policy."grant"
  WITH CHECK (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory', 'resolve_link', 'linkedin_jobs', 'ask_user', 'work_item')
    OR policy.registry_tool_visible(tool_id, user_id))
    AND mode = 'allow' AND limits IS NULL
    AND (actions IS NULL OR (cardinality(actions) <= 100 AND array_position(actions, NULL) IS NULL)));

ALTER POLICY registry_first_party_delete ON policy."grant"
  USING (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory', 'resolve_link', 'linkedin_jobs', 'ask_user', 'work_item')
    OR policy.registry_tool_visible(tool_id, user_id)));

-- Default-rule policies and purge, as 0241_ask_user_tool.sql with 'work_item' in the first-party
-- list.
ALTER POLICY registry_default_rule_insert ON policy.policy_rule
  WITH CHECK (scope = 'agent' AND scope_ref IS NOT NULL
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND ((mode = 'ask' AND always_ask AND conditions IN (
        '{"tool_ref":"files@*:delete"}'::jsonb, '{"tool_ref":"routines@*:delete"}'::jsonb,
        '{"tool_ref":"computer@*:start_program"}'::jsonb))
      OR (((mode = 'ask' AND always_ask) OR mode = 'deny')
        AND policy.registry_rule_tool_id(conditions)
          NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory', 'resolve_link', 'linkedin_jobs', 'ask_user', 'work_item')
        AND policy.registry_tool_visible(policy.registry_rule_tool_id(conditions), user_id))));

ALTER POLICY registry_default_rule_delete ON policy.policy_rule
  USING (scope = 'agent' AND scope_ref IS NOT NULL
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND ((mode = 'ask' AND always_ask AND conditions IN (
        '{"tool_ref":"files@*:delete"}'::jsonb, '{"tool_ref":"routines@*:delete"}'::jsonb,
        '{"tool_ref":"computer@*:start_program"}'::jsonb))
      OR (((mode = 'ask' AND always_ask) OR mode = 'deny')
        AND policy.registry_rule_tool_id(conditions)
          NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory', 'resolve_link', 'linkedin_jobs', 'ask_user', 'work_item')
        AND policy.registry_tool_visible(policy.registry_rule_tool_id(conditions), user_id))));

-- 3. registry_first_party_update, as 0222_grant_actions.sql with the full list.
ALTER POLICY registry_first_party_update ON policy."grant"
  USING (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory', 'resolve_link', 'linkedin_jobs', 'ask_user', 'work_item')
    OR policy.registry_tool_visible(tool_id, user_id)))
  WITH CHECK (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory', 'resolve_link', 'linkedin_jobs', 'ask_user', 'work_item')
    OR policy.registry_tool_visible(tool_id, user_id))
    AND actions IS NOT NULL AND cardinality(actions) <= 100 AND array_position(actions, NULL) IS NULL);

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
            NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory', 'resolve_link', 'linkedin_jobs', 'ask_user', 'work_item')));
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

-- 4. Handle lookups for the tool (ADR 0003, Tool route and finding 3). The model names an agent by
-- handle; the worker turns it into an id here, and turns the ids of a result back into handles.
-- Both are SECURITY DEFINER functions of registry_owner that filter on the caller's app.user_id
-- and return nothing when it is unset, as registry.room_author_handles (0088) does; the handle
-- table's public-read policy would otherwise show every tenant's handles. USAGE on schema registry
-- only resolves the function name; it exposes no table.
-- agent_by_handle takes a handle with its '@' (the form the registry stores), lowercases it and
-- answers the id of the live (not archived) agent that holds it as an active handle of the
-- caller's user, else NULL. A reserved (renamed-away) handle is deliberately not followed: the
-- tool names the agent's current handle only.
CREATE OR REPLACE FUNCTION registry.work_item_agent_by_handle(p_handle text)
RETURNS public.ulid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, registry, public
AS $$
  SELECT h.agent_id
  FROM registry.handle h
  JOIN registry.agent a ON a.id = h.agent_id AND a.owner_id = h.owner_id
  WHERE coalesce(current_setting('app.user_id', true), '') <> ''
    AND h.owner_id = current_setting('app.user_id', true)
    AND h.state = 'active'
    AND a.archived_at IS NULL
    AND p_handle ~ '^@[A-Za-z0-9][A-Za-z0-9-]{1,37}[A-Za-z0-9]$'
    AND h.handle = lower(p_handle)
$$;
ALTER FUNCTION registry.work_item_agent_by_handle(text) OWNER TO registry_owner;
REVOKE ALL ON FUNCTION registry.work_item_agent_by_handle(text) FROM PUBLIC;
GRANT USAGE ON SCHEMA registry TO agent_worker_work_item;
GRANT EXECUTE ON FUNCTION registry.work_item_agent_by_handle(text) TO agent_worker_work_item;

-- work_item_agent_handles: the active handle of each agent id of the caller's user in the list (at
-- most the first 100 ids are read), so a result can name agents the way the model does. An
-- archived agent keeps its handle row until it is purged, so it is named too.
CREATE OR REPLACE FUNCTION registry.work_item_agent_handles(p_agent_ids text[])
RETURNS TABLE (agent_id text, handle text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, registry, public
AS $$
  SELECT DISTINCT ON (h.agent_id) h.agent_id::text, h.handle
  FROM registry.handle h
  WHERE coalesce(current_setting('app.user_id', true), '') <> ''
    AND h.owner_id = current_setting('app.user_id', true)
    AND h.state = 'active'
    AND h.agent_id::text = ANY (p_agent_ids[1:100])
  ORDER BY h.agent_id, h.handle
$$;
ALTER FUNCTION registry.work_item_agent_handles(text[]) OWNER TO registry_owner;
REVOKE ALL ON FUNCTION registry.work_item_agent_handles(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry.work_item_agent_handles(text[]) TO agent_worker_work_item;
