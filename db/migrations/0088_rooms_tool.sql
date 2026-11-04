-- Owning component: operational-store (schemas tools, runtime, policy and registry; additive, idempotent).
-- Adds `rooms` as the eighth first-party tool (list the rooms the agent belongs to, read a room's
-- recent messages, and post a message to one):
-- 1. Role agent_worker_rooms, as 0086 does for secrets: SELECT on runtime.room, runtime.room_member
--    and history.interaction_turn. The tenant_isolation policies of 0030 and 0008 key on
--    app.user_id and have no TO clause, so they already bind this role; no policy is added. The
--    executor limits a read to rooms where the agent has a room_member row. The role gets no
--    access to registry.handle (its handle_public_read policy lets any tenant read every handle);
--    it resolves author handles only through registry.room_author_handles, a definer function
--    that returns the current user's active handles for the agent ids it is given. A post's
--    inserts use agent_worker_writer; the only thing this role may ask of the event log is the
--    count event_log.room_post_count returns.
-- 2. Seeds `rooms` as a global catalogue row and approved version 1, as 0082 and 0086 do. The row
--    must equal the `rooms` entry of FIRST_PARTY_TOOL_SEEDS in
--    packages/api-contract/src/first-party-tools.ts. Existing agents are backfilled by 0089: their
--    definitions are immutable, so a tool reaches an agent when a new definition version lists it
--    (registry syncFirstPartyGrants).
-- 3. Widens the user_tool_defaults tool_id CHECK, the first-party grant and default-rule policies
--    and registry.purge_agent to name 'rooms' (as 0086).

-- 1. Role and grants.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_worker_rooms') THEN
    CREATE ROLE agent_worker_rooms NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'agent_worker_rooms', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT agent_worker_rooms TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA runtime, history TO agent_worker_rooms;
GRANT SELECT ON runtime.room, runtime.room_member TO agent_worker_rooms;
GRANT SELECT ON history.interaction_turn TO agent_worker_rooms;

-- Author handles of a room page. SECURITY DEFINER as registry_owner (owner of registry.handle, as
-- registry.purge_agent): the handle table's public-read policy would show every tenant's handles,
-- so the function itself filters on the caller's app.user_id and returns nothing when it is unset.
-- USAGE on schema registry is needed only to resolve the function name; it exposes no table.
CREATE OR REPLACE FUNCTION registry.room_author_handles(p_agent_ids text[])
RETURNS TABLE (agent_id text, handle text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, registry, public
AS $$
  SELECT DISTINCT ON (h.agent_id) h.agent_id::text, h.handle
  FROM registry.handle h
  WHERE coalesce(current_setting('app.user_id', true), '') <> ''
    AND h.owner_id = current_setting('app.user_id', true)
    AND h.state = 'active'
    AND h.agent_id::text = ANY (p_agent_ids)
  ORDER BY h.agent_id, h.handle
$$;
ALTER FUNCTION registry.room_author_handles(text[]) OWNER TO registry_owner;
REVOKE ALL ON FUNCTION registry.room_author_handles(text[]) FROM PUBLIC;
GRANT USAGE ON SCHEMA registry TO agent_worker_rooms;
GRANT EXECUTE ON FUNCTION registry.room_author_handles(text[]) TO agent_worker_rooms;

-- Room posts of a task in the current tenant, for the per-task cap of the post action. SECURITY
-- DEFINER as event_log_owner: agent_worker_writer may read only model-call summaries (0045), and
-- this returns a count, no rows. FORCE ROW LEVEL SECURITY keeps tenant_isolation on the owner, and
-- USAGE on schema event_log is needed only to resolve the function name; it exposes no table.
CREATE OR REPLACE FUNCTION event_log.room_post_count(p_task_id text)
RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, event_log, public
AS $$
  SELECT count(*)::integer
  FROM event_log.event e
  WHERE e.user_id = current_setting('app.user_id', true)
    AND e.task_id = p_task_id
    AND e.type = 'agent.reply'
    AND e.payload->>'via' = 'room_post'
$$;
ALTER FUNCTION event_log.room_post_count(text) OWNER TO event_log_owner;
REVOKE ALL ON FUNCTION event_log.room_post_count(text) FROM PUBLIC;
GRANT USAGE ON SCHEMA event_log TO agent_worker_rooms;
GRANT EXECUTE ON FUNCTION event_log.room_post_count(text) TO agent_worker_rooms;

-- The dev service role inherits the NOLOGIN role, only where it exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_agent_worker') THEN
    GRANT agent_worker_rooms TO magnet_agent_worker;
  END IF;
END
$$;

-- 2. Seed. As 0082: the system user id is set and FORCE is lifted for the seed, then restored in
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
    'rooms',
    'rooms',
    'List the rooms you belong to, read their recent messages and post to them on demand. Limited to rooms you are a member of. Nothing is loaded automatically.',
    $json${"allowed_domains":["internal:rooms"],"actions":{"list":{"description":"List the rooms you are a member of, with their ids and titles.","destination":"internal:rooms","input_schema":{"type":"object","properties":{},"required":[],"additionalProperties":false}},"read":{"description":"Read recent messages of one of your rooms, oldest first. Each message has id, author, role, created_at and text. When older messages exist the result has a before cursor: pass it as before to read the page of older messages.","destination":"internal:rooms","input_schema":{"type":"object","properties":{"room_id":{"type":"string","description":"Id of one of your rooms, from list."},"limit":{"type":"integer","minimum":1,"maximum":50,"description":"Most messages to return. Default 20."},"before":{"type":"string","description":"Message id: return only messages older than this one."}},"required":["room_id"],"additionalProperties":false}},"post":{"description":"Post a message to one of your rooms, as you. Everyone in the room can see it, so post only what the user asked you to share there.","destination":"internal:rooms","input_schema":{"type":"object","properties":{"room_id":{"type":"string","description":"Id of one of your rooms, from list."},"text":{"type":"string","minLength":1,"maxLength":4000,"description":"The message text."}},"required":["room_id","text"],"additionalProperties":false}}}}$json$::jsonb,
    '{"list":"read","read":"read","post":"write-reversible"}'::jsonb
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

-- 3. user_tool_defaults CHECK, as 0082 section 2.
ALTER TABLE runtime.user_tool_defaults DROP CONSTRAINT IF EXISTS user_tool_defaults_tool_id_check;
ALTER TABLE runtime.user_tool_defaults ADD CONSTRAINT user_tool_defaults_tool_id_check
  CHECK (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms'));

-- Policies and purge, as 0083 with 'rooms' in the first-party list. ALTER POLICY keeps the names and RESTRICTIVE kind set by 0056 and 0064.
ALTER POLICY registry_first_party_insert ON policy."grant"
  WITH CHECK (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms')
    OR policy.registry_tool_visible(tool_id, user_id)));

ALTER POLICY registry_first_party_delete ON policy."grant"
  USING (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms')
    OR policy.registry_tool_visible(tool_id, user_id)));

ALTER POLICY registry_default_rule_insert ON policy.policy_rule
  WITH CHECK (scope = 'agent' AND scope_ref IS NOT NULL
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND ((mode = 'ask' AND always_ask AND conditions IN (
        '{"tool_ref":"files@*:delete"}'::jsonb, '{"tool_ref":"routines@*:delete"}'::jsonb))
      OR (((mode = 'ask' AND always_ask) OR mode = 'deny')
        AND policy.registry_rule_tool_id(conditions)
          NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms')
        AND policy.registry_tool_visible(policy.registry_rule_tool_id(conditions), user_id))));

ALTER POLICY registry_default_rule_delete ON policy.policy_rule
  USING (scope = 'agent' AND scope_ref IS NOT NULL
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND ((mode = 'ask' AND always_ask AND conditions IN (
        '{"tool_ref":"files@*:delete"}'::jsonb, '{"tool_ref":"routines@*:delete"}'::jsonb))
      OR (((mode = 'ask' AND always_ask) OR mode = 'deny')
        AND policy.registry_rule_tool_id(conditions)
          NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms')
        AND policy.registry_tool_visible(policy.registry_rule_tool_id(conditions), user_id))));

-- Purge. As 0083, with 'rooms' in the first-party list.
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
