-- Owning component: operational-store (schemas tools and policy; additive, idempotent; issue #332).
-- 1. Seeds the three first-party tools (web_fetch, web_search, files) as global catalogue rows
--    (owner_id / user_id NULL, readable by every tenant) and upgrades rows left by an earlier
--    seed. The rows equal FIRST_PARTY_TOOL_SEEDS in packages/api-contract/src/first-party-tools.ts.
-- 2. Closes a tenant hole: the tenant_isolation policies had no WITH CHECK, so their USING
--    expression also admitted a tenant INSERT of a NULL-owner "global" row.
-- 3. Lets the Agent Registry keep each agent's first-party grants in sync with its allowlist
--    (INSERT, DELETE on policy."grant") and lets the SECURITY DEFINER purge delete them. The
--    registry is restricted by RESTRICTIVE policies to the three first-party tool ids, and a
--    partial unique index keeps one first-party grant per (user, agent, tool).
-- 4. Protects the global catalogue rows: RESTRICTIVE UPDATE and DELETE policies on tools.tool and
--    tools.tool_version let a tenant change only rows it owns. A global (NULL-owner) row can be
--    changed only under the system user id, the context RecordRedteamResult runs under.
-- 5. Lets the Agent Registry seed a per-agent default always-ask policy_rule for files@*:delete
--    with its files grant (INSERT, DELETE on policy.policy_rule, restricted by RESTRICTIVE
--    policies to exactly that rule shape; a partial unique index keeps one per agent), and
--    extends the SECURITY DEFINER purge to delete it with the agent.

-- 1. Seed. Done before the policies change, so a re-run inserts and updates nothing that a
--    policy would have to check. The upgrade UPDATEs below change global rows, which the section 4
--    policies (present on a re-run) admit only under the system user id (transaction-local, reset
--    at the end of this section). A later global seed must likewise lift FORCE RLS or run under
--    the system id, as 0050 and 0054 do for their backfills.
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
    'web_fetch',
    'web',
    'Fetch web pages and text documents.',
    $json${"allowed_domains":["*"],"actions":{"fetch":{"description":"Fetch a web page or text document by URL and return a window of its readable text. Use next_offset to read long pages in pieces.","destination_arg":"url","max_redirects":3,"input_schema":{"type":"object","properties":{"url":{"type":"string","description":"Absolute http or https URL to fetch."},"offset":{"type":"integer","minimum":0,"description":"First character of the text to return. Default 0."},"max_chars":{"type":"integer","minimum":1,"maximum":8000,"description":"Most characters to return. Default 6000."}},"required":["url"],"additionalProperties":false}}}}$json$::jsonb,
    '{"fetch":"read"}'::jsonb
  ),
  (
    'web_search',
    'web',
    'Search the web.',
    $json${"allowed_domains":["api.search.brave.com"],"actions":{"search":{"description":"Search the web and return result titles, URLs and short snippets.","destination":"https://api.search.brave.com/res/v1/web/search","credential_handle":"web-search","input_schema":{"type":"object","properties":{"query":{"type":"string","description":"The search query."},"count":{"type":"integer","minimum":1,"maximum":10,"description":"Number of results to return. Default 10."}},"required":["query"],"additionalProperties":false}}}}$json$::jsonb,
    '{"search":"read"}'::jsonb
  ),
  (
    'files',
    'files',
    'Read, list, write and delete files in the agent''s own folder.',
    $json${"allowed_domains":["internal:files"],"actions":{"read":{"description":"Read a text file from the agent's own folder.","destination":"internal:files","input_schema":{"type":"object","properties":{"path":{"type":"string","description":"Path relative to the agent's folder."},"offset":{"type":"integer","minimum":0,"description":"First character to return. Default 0."},"max_chars":{"type":"integer","minimum":1,"maximum":8000,"description":"Most characters to return. Default 8000."}},"required":["path"],"additionalProperties":false}},"list":{"description":"List files in the agent's own folder, 100 per page.","destination":"internal:files","input_schema":{"type":"object","properties":{"prefix":{"type":"string","description":"Only list paths starting with this prefix."},"cursor":{"type":"string","description":"Path after which the page starts."}},"additionalProperties":false}},"write":{"description":"Create or replace a text file in the agent's own folder.","destination":"internal:files","input_schema":{"type":"object","properties":{"path":{"type":"string","description":"Path relative to the agent's folder."},"content":{"type":"string","description":"New UTF-8 text content."},"expected_version":{"type":"integer","minimum":0,"description":"Version the file must currently have; 0 means it must not exist."}},"required":["path","content"],"additionalProperties":false}},"delete":{"description":"Delete a file from the agent's own folder.","destination":"internal:files","input_schema":{"type":"object","properties":{"path":{"type":"string","description":"Path relative to the agent's folder."},"expected_version":{"type":"integer","minimum":0,"description":"Version the file must currently have."}},"required":["path"],"additionalProperties":false}}}}$json$::jsonb,
    '{"read":"read","list":"read","write":"write-reversible","delete":"write-irreversible"}'::jsonb
  );

-- A tenant-owned tool that already holds one of these ids cannot be replaced: the id is the
-- primary key, so such a row is left alone (DO NOTHING) and the global row is not created.
INSERT INTO tools.tool (id, owner_id, kind, name)
SELECT s.tool_id, NULL, 'builtin', s.name
FROM pg_temp.first_party_seed s
WHERE NOT EXISTS (SELECT 1 FROM tools.tool t WHERE t.id = s.tool_id)
ON CONFLICT (id) DO NOTHING;

-- Upgrade a global row left by an earlier seed.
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

-- Upgrade a global version 1 left by an earlier seed. Version content is immutable (0011), so
-- the trigger is lifted only for this statement, and only when a row actually differs.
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
SELECT set_config('app.user_id', '', true);

-- 2. Tenant writes. A tenant may only create rows it owns: the USING expression above also
--    admitted owner_id / user_id NULL. tools.tool gets a WITH CHECK. tools.tool_version gets a
--    RESTRICTIVE INSERT policy instead, because RecordRedteamResult updates catalogue rows
--    (user_id NULL) under the system user and a WITH CHECK would reject those updates.
ALTER POLICY tenant_isolation ON tools.tool
  USING (owner_id IS NULL OR owner_id = current_setting('app.user_id', true))
  WITH CHECK (owner_id = current_setting('app.user_id', true));

DROP POLICY IF EXISTS tenant_insert ON tools.tool_version;
CREATE POLICY tenant_insert ON tools.tool_version AS RESTRICTIVE FOR INSERT
  WITH CHECK (user_id = current_setting('app.user_id', true));

-- 3. Grants. The registry writes an agent's first-party grants in the transaction that changes
--    its allowlist; the purge function (owner registry_owner) deletes them with the agent.
GRANT INSERT, DELETE ON policy."grant" TO registry_service;
GRANT DELETE ON policy."grant" TO registry_owner;

-- The registry may only insert or delete grants for the three first-party tools. RESTRICTIVE
-- policies are ANDed with tenant_isolation, so a tenant scope is still required. A NULL tool_id
-- is refused too. The list equals FIRST_PARTY_TOOL_SEEDS. registry_owner (purge) is not
-- covered: it must delete all of an agent's grants.
DROP POLICY IF EXISTS registry_first_party_insert ON policy."grant";
CREATE POLICY registry_first_party_insert ON policy."grant" AS RESTRICTIVE FOR INSERT
  TO registry_service
  WITH CHECK (tool_id IN ('web_fetch', 'web_search', 'files'));

DROP POLICY IF EXISTS registry_first_party_delete ON policy."grant";
CREATE POLICY registry_first_party_delete ON policy."grant" AS RESTRICTIVE FOR DELETE
  TO registry_service
  USING (tool_id IN ('web_fetch', 'web_search', 'files'));

-- One first-party grant per (user, agent, tool): concurrent syncs use ON CONFLICT DO NOTHING.
-- Duplicates left by a race before this index are removed first, keeping the most restrictive
-- mode (deny, then approve, then allow). The index is partial so duplicates of other tools
-- cannot break the migration.
DELETE FROM policy."grant" g
USING (
  SELECT ctid AS row_id,
         row_number() OVER (
           PARTITION BY user_id, agent_id, tool_id
           ORDER BY CASE mode WHEN 'deny' THEN 0 WHEN 'approve' THEN 1 ELSE 2 END, ctid
         ) AS rn
    FROM policy."grant"
   WHERE tool_id IN ('web_fetch', 'web_search', 'files')
) d
WHERE g.ctid = d.row_id AND d.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS grant_first_party_key
  ON policy."grant" (user_id, agent_id, tool_id)
  WHERE tool_id IN ('web_fetch', 'web_search', 'files');

-- 4. Catalogue protection. tenant_isolation admits every tenant's UPDATE and DELETE of global
--    (NULL-owner) rows because its USING expression also matches them. These RESTRICTIVE
--    policies (no TO clause: they bind every role subject to RLS) narrow UPDATE and DELETE to
--    rows the tenant owns. A global row can be changed only under the system user id
--    00000000000000000000000000 (SYSTEM_USER_ID), the context RecordRedteamResult runs under for
--    catalogue rows; that is the only way a global row can be changed. A later global seed must
--    lift FORCE RLS (or set the system id) as 0050 and 0054 do.
DROP POLICY IF EXISTS tenant_update ON tools.tool_version;
CREATE POLICY tenant_update ON tools.tool_version AS RESTRICTIVE FOR UPDATE
  USING (user_id = current_setting('app.user_id', true)
    OR (user_id IS NULL AND current_setting('app.user_id', true) = '00000000000000000000000000'))
  WITH CHECK (user_id = current_setting('app.user_id', true)
    OR (user_id IS NULL AND current_setting('app.user_id', true) = '00000000000000000000000000'));

DROP POLICY IF EXISTS tenant_delete ON tools.tool_version;
CREATE POLICY tenant_delete ON tools.tool_version AS RESTRICTIVE FOR DELETE
  USING (user_id = current_setting('app.user_id', true)
    OR (user_id IS NULL AND current_setting('app.user_id', true) = '00000000000000000000000000'));

DROP POLICY IF EXISTS tenant_update ON tools.tool;
CREATE POLICY tenant_update ON tools.tool AS RESTRICTIVE FOR UPDATE
  USING (owner_id = current_setting('app.user_id', true)
    OR (owner_id IS NULL AND current_setting('app.user_id', true) = '00000000000000000000000000'))
  WITH CHECK (owner_id = current_setting('app.user_id', true)
    OR (owner_id IS NULL AND current_setting('app.user_id', true) = '00000000000000000000000000'));

DROP POLICY IF EXISTS tenant_delete ON tools.tool;
CREATE POLICY tenant_delete ON tools.tool AS RESTRICTIVE FOR DELETE
  USING (owner_id = current_setting('app.user_id', true)
    OR (owner_id IS NULL AND current_setting('app.user_id', true) = '00000000000000000000000000'));

-- 5. Default files.delete rule. When the registry gives an agent its files grant it also seeds a
--    per-agent always-ask rule for files@*:delete. The registry may insert or delete only rows of
--    exactly that shape (RESTRICTIVE policies, ANDed with tenant_isolation); it cannot update
--    rules or touch any other. registry_owner (purge) is not covered by the TO registry_service
--    policies.
GRANT SELECT, INSERT, DELETE ON policy.policy_rule TO registry_service;
GRANT SELECT, DELETE ON policy.policy_rule TO registry_owner;

DROP POLICY IF EXISTS registry_default_rule_insert ON policy.policy_rule;
CREATE POLICY registry_default_rule_insert ON policy.policy_rule AS RESTRICTIVE FOR INSERT
  TO registry_service
  WITH CHECK (scope = 'agent' AND scope_ref IS NOT NULL AND mode = 'ask' AND always_ask
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND conditions = '{"tool_ref":"files@*:delete"}'::jsonb);

DROP POLICY IF EXISTS registry_default_rule_delete ON policy.policy_rule;
CREATE POLICY registry_default_rule_delete ON policy.policy_rule AS RESTRICTIVE FOR DELETE
  TO registry_service
  USING (scope = 'agent' AND scope_ref IS NOT NULL AND mode = 'ask' AND always_ask
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND conditions = '{"tool_ref":"files@*:delete"}'::jsonb);

-- One default rule per (user, agent): concurrent syncs use ON CONFLICT DO NOTHING. Duplicates of
-- exactly this shape left by a race before the index are removed first.
DELETE FROM policy.policy_rule r
USING (
  SELECT ctid AS row_id,
         row_number() OVER (PARTITION BY user_id, scope_ref ORDER BY ctid) AS rn
    FROM policy.policy_rule
   WHERE scope = 'agent' AND scope_ref IS NOT NULL AND mode = 'ask' AND always_ask
     AND created_from_approval_id IS NULL AND expires_at IS NULL
     AND conditions = '{"tool_ref":"files@*:delete"}'::jsonb
) d
WHERE r.ctid = d.row_id AND d.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS policy_rule_default_files_delete_key
  ON policy.policy_rule (user_id, scope_ref)
  WHERE scope = 'agent' AND scope_ref IS NOT NULL AND mode = 'ask' AND always_ask
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND conditions = '{"tool_ref":"files@*:delete"}'::jsonb;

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
      AND created_from_approval_id IS NULL AND always_ask AND mode = 'ask'
      AND conditions = '{"tool_ref":"files@*:delete"}'::jsonb;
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
