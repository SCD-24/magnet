-- Owning component: operational-store (schemas tools, registry, policy; in-place update of one
-- seeded row, policy and purge widening, one index and two backfills, all idempotent).
-- `computer` gains `start_program` (write-irreversible), `list_programs` and `program_logs`
-- (read) and `stop_program` (write-reversible). start_program is irreversible on purpose: a
-- reversible computer write skips the judge and is exempt from the taint ask in the Guard.
-- 1. As 0091: the `computer` row then equals the `computer` entry of FIRST_PARTY_TOOL_SEEDS in
--    packages/api-contract/src/first-party-tools.ts. FORCE is lifted for the update, with the
--    system user id set, and the immutability trigger only for the update; both are restored
--    below (one transaction per migration file).
-- 2. As 0083: the registry_service policies and the purge function admit the default always-ask
--    rule of conditions {"tool_ref":"computer@*:start_program"}, beside the two delete rules, so
--    starting a program asks the user unless the user relaxes the rule per agent.
-- 3. As 0072: one such default rule per (user, agent), so the Agent Registry can seed it with
--    ON CONFLICT DO NOTHING. Duplicates of exactly this shape are removed first.
-- 4. As 0091: tools reach an agent through its definition's spec.tools and definitions are
--    immutable, so every agent, archived ones included, whose active definition lists `computer`
--    version 1 with `exec` but without `start_program` gets a new definition version at
--    max(version) + 1: the active spec with the four actions appended to that entry and every
--    other key kept. An agent whose computer entry has no `exec` stays as it is. risky is true;
--    a registry.deployment row records it and active_definition_version moves to it. Tasks pin
--    their own definition version, so a running task keeps the version it started on.
-- 5. Every agent that already holds a `computer` grant gets the default always-ask rule, as a
--    new agent does from the Agent Registry, so an existing agent also asks before it starts a
--    program. A rule that already exists is kept.
ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '00000000000000000000000000', true);

DO $$
DECLARE
  new_description constant text := $desc$You have your own Linux desktop VM. Prefer exec and ui_tree to act and read state; use screenshot to see the screen or verify an outcome. Use move, click, type, key and scroll only when exec cannot do it. Use ui_tree first and click at the center of an element's bounds; take screenshots only to verify visually. ui_tree returns a compact flat numbered list: [n] role "name" = value {states} @x,y,w,h. move, click, type, key, scroll and set_value return JSON {changed, focused}: changed says whether the screen changed (null when unknown); focused is the focused element {window_title, role, name, value?} or null. wait_for returns JSON {found, waited_ms, match?}. exec stops when its command ends; use start_program for a server or daemon that must keep running, then list_programs, program_logs and stop_program.$desc$;
  new_schema constant jsonb := $json${"allowed_domains":["internal:computer"],"actions":{"move":{"description":"Move the mouse pointer to screen coordinates.","destination":"internal:computer","input_schema":{"type":"object","properties":{"x":{"type":"integer","description":"Horizontal pixel position."},"y":{"type":"integer","description":"Vertical pixel position."}},"required":["x","y"],"additionalProperties":false}},"click":{"description":"Click a mouse button, optionally at screen coordinates x,y (both required together). Prefer this over move+click.","destination":"internal:computer","input_schema":{"type":"object","properties":{"button":{"type":"string","description":"Mouse button: 1 left, 2 middle, 3 right."},"x":{"type":"integer","description":"Horizontal pixel position; give with y."},"y":{"type":"integer","description":"Vertical pixel position; give with x."}},"required":["button"],"additionalProperties":false}},"type":{"description":"Type text into the focused window.","destination":"internal:computer","input_schema":{"type":"object","properties":{"text":{"type":"string","description":"The text to type."}},"required":["text"],"additionalProperties":false}},"key":{"description":"Press a key or key combination.","destination":"internal:computer","input_schema":{"type":"object","properties":{"combo":{"type":"string","description":"Key combination, for example ctrl+l."}},"required":["combo"],"additionalProperties":false}},"scroll":{"description":"Scroll at the current pointer position, or at x,y when both are given.","destination":"internal:computer","input_schema":{"type":"object","properties":{"direction":{"type":"string","description":"One of up, down, left, right."},"amount":{"type":"integer","minimum":1,"maximum":20,"description":"Wheel notches to scroll, 1 to 20; default 1."},"x":{"type":"integer","description":"Horizontal pixel position; give with y."},"y":{"type":"integer","description":"Vertical pixel position; give with x."}},"required":["direction"],"additionalProperties":false}},"exec":{"description":"Run a shell command in the VM and return its output.","destination":"internal:computer","input_schema":{"type":"object","properties":{"command":{"type":"string","description":"The shell command to run."},"timeout_s":{"type":"integer","description":"Seconds to wait before the command is stopped."}},"required":["command","timeout_s"],"additionalProperties":false}},"wait_for":{"description":"Wait until text appears in a node name, node value or window title, or, with gone, until it no longer appears. Returns JSON {found, waited_ms, match?: {role, name, bounds: [x, y, w, h]}}; found is false when the timeout passes.","destination":"internal:computer","input_schema":{"type":"object","properties":{"text":{"type":"string","minLength":1,"maxLength":200,"description":"The text to wait for."},"timeout_s":{"type":"integer","minimum":1,"maximum":30,"description":"Seconds to wait, 1 to 30; default 10."},"gone":{"type":"boolean","description":"Wait for the text to disappear; default false."}},"required":["text"],"additionalProperties":false}},"set_value":{"description":"Set the value of the slider, spin button, combo box, list, select or editable text at screen coordinates x,y. Returns JSON {ok, role, name, value_after, changed, focused}.","destination":"internal:computer","input_schema":{"type":"object","properties":{"x":{"type":"integer","description":"Horizontal pixel position."},"y":{"type":"integer","description":"Vertical pixel position."},"value":{"type":"string","description":"The value: a number, an option name or text; at most 4096 bytes."}},"required":["x","y","value"],"additionalProperties":false}},"ui_tree":{"description":"Return the accessibility tree of the current desktop.","destination":"internal:computer","input_schema":{"type":"object","properties":{},"required":[],"additionalProperties":false}},"screenshot":{"description":"Capture the screen as an image.","destination":"internal:computer","input_schema":{"type":"object","properties":{},"required":[],"additionalProperties":false}},"install_packages":{"description":"Install Debian packages (apt) in your VM. Ask the user first; every install needs their approval. Only what the task needs.","destination":"internal:computer","input_schema":{"type":"object","properties":{"packages":{"type":"array","items":{"type":"string","pattern":"^[a-z0-9][a-z0-9+.-]{1,62}$"},"minItems":1,"maxItems":10,"uniqueItems":true,"description":"Debian package names to install, in order."}},"required":["packages"],"additionalProperties":false}},"start_program":{"description":"Start a long-running command (a server or daemon) in your VM so it keeps running after this call returns, unlike exec. Ask the user first by default. The VM stays awake only while you have an unfinished task; after that the program freezes with the VM until its next wake. It does not restart after the VM boots cold. It must listen on a loopback TCP port in 41000-48999. It cannot use unix domain sockets, so set any software that needs one to TCP.","destination":"internal:computer","input_schema":{"type":"object","properties":{"name":{"type":"string","pattern":"^[a-z0-9][a-z0-9_-]{0,31}$","description":"A new name for the program; one name per running program."},"command":{"type":"string","minLength":1,"maxLength":4096,"description":"The shell command to run in the background."}},"required":["name","command"],"additionalProperties":false}},"list_programs":{"description":"List your background programs with their name and state: running, exited or failed.","destination":"internal:computer","input_schema":{"type":"object","properties":{},"required":[],"additionalProperties":false}},"program_logs":{"description":"Return the most recent output lines of a background program, running or stopped.","destination":"internal:computer","input_schema":{"type":"object","properties":{"name":{"type":"string","pattern":"^[a-z0-9][a-z0-9_-]{0,31}$","description":"Name of the program, as given to start_program."},"tail_lines":{"type":"integer","minimum":1,"maximum":1000,"description":"Lines to return from the end, 1 to 1000; default 200."}},"required":["name"],"additionalProperties":false}},"stop_program":{"description":"Stop a background program you started.","destination":"internal:computer","input_schema":{"type":"object","properties":{"name":{"type":"string","pattern":"^[a-z0-9][a-z0-9_-]{0,31}$","description":"Name of the program, as given to start_program."}},"required":["name"],"additionalProperties":false}}}}$json$::jsonb;
  new_risk constant jsonb := $json${"move":"write-reversible","click":"write-reversible","type":"write-reversible","key":"write-reversible","scroll":"write-reversible","exec":"write-reversible","wait_for":"read","set_value":"write-reversible","ui_tree":"read","screenshot":"read","install_packages":"write-irreversible","start_program":"write-irreversible","list_programs":"read","program_logs":"read","stop_program":"write-reversible"}$json$::jsonb;
BEGIN
  IF EXISTS (
    SELECT 1 FROM tools.tool_version v
    WHERE v.tool_id = 'computer' AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM new_schema
        OR v.description IS DISTINCT FROM new_description
        OR v.risk_classes IS DISTINCT FROM new_risk)
  ) THEN
    ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable;
    UPDATE tools.tool_version v
    SET schema = new_schema, description = new_description, risk_classes = new_risk
    WHERE v.tool_id = 'computer' AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM new_schema
        OR v.description IS DISTINCT FROM new_description
        OR v.risk_classes IS DISTINCT FROM new_risk);
    ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable;
  END IF;
END
$$;

ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '', true);

-- 2. Policies as 0088 and purge as 0100, with the start_program rule added to the admitted default
--    rules.
ALTER POLICY registry_default_rule_insert ON policy.policy_rule
  WITH CHECK (scope = 'agent' AND scope_ref IS NOT NULL
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND ((mode = 'ask' AND always_ask AND conditions IN (
        '{"tool_ref":"files@*:delete"}'::jsonb, '{"tool_ref":"routines@*:delete"}'::jsonb,
        '{"tool_ref":"computer@*:start_program"}'::jsonb))
      OR (((mode = 'ask' AND always_ask) OR mode = 'deny')
        AND policy.registry_rule_tool_id(conditions)
          NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms')
        AND policy.registry_tool_visible(policy.registry_rule_tool_id(conditions), user_id))));

ALTER POLICY registry_default_rule_delete ON policy.policy_rule
  USING (scope = 'agent' AND scope_ref IS NOT NULL
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND ((mode = 'ask' AND always_ask AND conditions IN (
        '{"tool_ref":"files@*:delete"}'::jsonb, '{"tool_ref":"routines@*:delete"}'::jsonb,
        '{"tool_ref":"computer@*:start_program"}'::jsonb))
      OR (((mode = 'ask' AND always_ask) OR mode = 'deny')
        AND policy.registry_rule_tool_id(conditions)
          NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms')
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

-- 3. One default start_program rule per (user, agent).
ALTER TABLE policy.policy_rule NO FORCE ROW LEVEL SECURITY;
DELETE FROM policy.policy_rule r
USING (
  SELECT ctid AS row_id,
         row_number() OVER (PARTITION BY user_id, scope_ref ORDER BY ctid) AS rn
    FROM policy.policy_rule
   WHERE scope = 'agent' AND scope_ref IS NOT NULL AND mode = 'ask' AND always_ask
     AND created_from_approval_id IS NULL AND expires_at IS NULL
     AND conditions = '{"tool_ref":"computer@*:start_program"}'::jsonb
) d
WHERE r.ctid = d.row_id AND d.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS policy_rule_default_computer_start_program_key
  ON policy.policy_rule (user_id, scope_ref)
  WHERE scope = 'agent' AND scope_ref IS NOT NULL AND mode = 'ask' AND always_ask
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND conditions = '{"tool_ref":"computer@*:start_program"}'::jsonb;

-- 4. Backfill of spec.tools.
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

-- True for the spec.tools entry this migration extends.
CREATE OR REPLACE FUNCTION pg_temp.lacks_programs(entry jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE
AS $$
  SELECT entry ->> 'tool_id' = 'computer' AND entry ->> 'version' = '1'
    AND jsonb_typeof(entry -> 'actions') = 'array'
    AND (entry -> 'actions') ? 'exec' AND NOT (entry -> 'actions') ? 'start_program'
$$;

ALTER TABLE registry.agent NO FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition NO FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.deployment NO FORCE ROW LEVEL SECURITY;

DROP TABLE IF EXISTS pg_temp.program_actions_backfill;
CREATE TEMP TABLE program_actions_backfill AS
SELECT a.id AS agent_id, a.owner_id, a.active_definition_version AS old_version,
       (SELECT max(m.version) FROM registry.agent_definition m WHERE m.agent_id = a.id) + 1
         AS new_version,
       d.spec || jsonb_build_object('tools', (
         SELECT jsonb_agg(
                  CASE WHEN pg_temp.lacks_programs(e.entry)
                       THEN e.entry || jsonb_build_object(
                         'actions', (e.entry -> 'actions')
                           || '["start_program","list_programs","program_logs","stop_program"]'::jsonb)
                       ELSE e.entry END
                  ORDER BY e.ord)
           FROM jsonb_array_elements(d.spec -> 'tools') WITH ORDINALITY AS e(entry, ord)))
         AS new_spec
  FROM registry.agent a
  JOIN registry.agent_definition d
    ON d.agent_id = a.id AND d.version = a.active_definition_version
 WHERE jsonb_typeof(d.spec -> 'tools') = 'array'
   AND EXISTS (
     SELECT 1 FROM jsonb_array_elements(
       CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
            ELSE '[]'::jsonb END) AS t(entry)
      WHERE pg_temp.lacks_programs(t.entry));

INSERT INTO registry.agent_definition (agent_id, version, spec, created_at, created_by, risky)
SELECT b.agent_id, b.new_version, b.new_spec, now(), 'migration:0101_program_actions', true
  FROM pg_temp.program_actions_backfill b;

INSERT INTO registry.deployment
  (id, agent_id, owner_id, version, kind, previous_version, eval_status, deployed_by)
SELECT pg_temp.backfill_ulid(), b.agent_id, b.owner_id, b.new_version, 'deploy', b.old_version,
       'acknowledged_unevaluated', 'migration:0101_program_actions'
  FROM pg_temp.program_actions_backfill b;

UPDATE registry.agent a SET active_definition_version = b.new_version
  FROM pg_temp.program_actions_backfill b
 WHERE a.id = b.agent_id;

DROP TABLE pg_temp.program_actions_backfill;
DROP FUNCTION pg_temp.lacks_programs(jsonb);

ALTER TABLE registry.deployment FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent FORCE ROW LEVEL SECURITY;

-- 5. Default always-ask rule for every agent that holds a computer grant.
ALTER TABLE policy."grant" NO FORCE ROW LEVEL SECURITY;
INSERT INTO policy.policy_rule (id, user_id, scope, scope_ref, conditions, mode, always_ask)
SELECT pg_temp.backfill_ulid(), g.user_id, 'agent', g.agent_id, '{"tool_ref":"computer@*:start_program"}'::jsonb, 'ask', true
  FROM policy."grant" g
 WHERE g.tool_id = 'computer'
ON CONFLICT DO NOTHING;
ALTER TABLE policy."grant" FORCE ROW LEVEL SECURITY;
ALTER TABLE policy.policy_rule FORCE ROW LEVEL SECURITY;

DROP FUNCTION pg_temp.backfill_ulid();
