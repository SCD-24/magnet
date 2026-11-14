-- Owning component: operational-store (schemas tools, registry; in-place update of two seeded
-- rows and one backfill, all idempotent).
-- Guidance round 2: the `computer` action descriptions (exec, exec_root, ui_tree,
-- install_packages, start_program) are rewritten and the keep-awake minute minimums rise to the
-- platform floor of 10; the `skills` propose description and the tool description change, and
-- `propose` joins the default skills grant (DEFAULT_AGENT_TOOLS).
-- 1. As 0136, 0146 and 0153: the `computer` and `skills` rows then equal their entries of
--    FIRST_PARTY_TOOL_SEEDS in packages/api-contract/src/first-party-tools.ts. FORCE is lifted
--    for the update, with the system user id set, and the immutability trigger only for the
--    update; both are restored below (one transaction per migration file).
-- 2. As 0153: every agent, archived ones included, whose active definition lists `skills`
--    version 1 without `propose` gets a new definition version at max(version) + 1: the active
--    spec with `propose` appended to that entry, and every other key kept. risky is true; a
--    registry.deployment row records it and active_definition_version moves to it. Tasks pin
--    their own definition version, so a running task keeps the version it started on.
ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '00000000000000000000000000', true);

DO $$
DECLARE
  computer_description constant text := $desc$You have your own Linux desktop VM. Prefer exec and ui_tree to act and read state; use screenshot to see the screen or verify an outcome. Use move, click, type, key and scroll only when exec cannot do it. Use ui_tree first and click at the center of an element's bounds; take screenshots only to verify visually. ui_tree returns a compact flat numbered list: [n] role "name" = value {states} @x,y,w,h. move, click, type, key, scroll and set_value return JSON {changed, focused}: changed says whether the screen changed (null when unknown); focused is the focused element {window_title, role, name, value?} or null. wait_for returns JSON {found, waited_ms, match?}. exec stops when its command ends; use start_program for a server or daemon that must keep running, then list_programs, program_logs and stop_program; keep_program_awake answers the check that asks whether a program started with keep_awake_minutes still needs the VM awake. wake_when asks to be woken later with a note, at a timeout or when a program stops; list_wakes and cancel_wake manage pending wakes. exec_root runs a command as root, only when the user has allowed root for you; use it only for system changes exec cannot make.$desc$;
  computer_schema constant jsonb := $json${"allowed_domains":["internal:computer"],"actions":{"move":{"description":"Move the mouse pointer to screen coordinates.","destination":"internal:computer","input_schema":{"type":"object","properties":{"x":{"type":"integer","description":"Horizontal pixel position."},"y":{"type":"integer","description":"Vertical pixel position."}},"required":["x","y"],"additionalProperties":false}},"click":{"description":"Click a mouse button, optionally at screen coordinates x,y (both required together). Prefer this over move+click.","destination":"internal:computer","input_schema":{"type":"object","properties":{"button":{"type":"string","description":"Mouse button: 1 left, 2 middle, 3 right."},"x":{"type":"integer","description":"Horizontal pixel position; give with y."},"y":{"type":"integer","description":"Vertical pixel position; give with x."}},"required":["button"],"additionalProperties":false}},"type":{"description":"Type text into the focused window.","destination":"internal:computer","input_schema":{"type":"object","properties":{"text":{"type":"string","description":"The text to type."}},"required":["text"],"additionalProperties":false}},"key":{"description":"Press a key or key combination.","destination":"internal:computer","input_schema":{"type":"object","properties":{"combo":{"type":"string","description":"Key combination, for example ctrl+l."}},"required":["combo"],"additionalProperties":false}},"scroll":{"description":"Scroll at the current pointer position, or at x,y when both are given.","destination":"internal:computer","input_schema":{"type":"object","properties":{"direction":{"type":"string","description":"One of up, down, left, right."},"amount":{"type":"integer","minimum":1,"maximum":20,"description":"Wheel notches to scroll, 1 to 20; default 1."},"x":{"type":"integer","description":"Horizontal pixel position; give with y."},"y":{"type":"integer","description":"Vertical pixel position; give with x."}},"required":["direction"],"additionalProperties":false}},"exec":{"description":"Run a shell command in your VM and wait for it. Returns its exit code, stdout and stderr. Past timeout_s it is killed and the result says TIMED OUT. Each call is a fresh shell in your home folder. For anything that must keep running or needs more than 600 seconds, use start_program.","destination":"internal:computer","input_schema":{"type":"object","properties":{"command":{"type":"string","description":"The shell command to run."},"timeout_s":{"type":"integer","minimum":1,"maximum":600,"description":"Seconds before the command is killed, 1 to 600: what the command needs plus a margin."}},"required":["command","timeout_s"],"additionalProperties":false}},"exec_root":{"description":"Run a shell command as root in your VM and return its output, for system changes such as dpkg -i or apt tools. Only available when the user has allowed root for you; every use needs the user's approval unless they skip approvals. Its network access is limited to apt mirrors, so download files with exec first.","destination":"internal:computer","input_schema":{"type":"object","properties":{"command":{"type":"string","description":"The shell command to run as root."},"timeout_s":{"type":"integer","minimum":1,"maximum":600,"description":"Seconds before the command is killed, 1 to 600: what the command needs plus a margin."}},"required":["command","timeout_s"],"additionalProperties":false}},"wait_for":{"description":"Wait until text appears in a node name, node value or window title, or, with gone, until it no longer appears. Returns JSON {found, waited_ms, match?: {role, name, bounds: [x, y, w, h]}}; found is false when the timeout passes.","destination":"internal:computer","input_schema":{"type":"object","properties":{"text":{"type":"string","minLength":1,"maxLength":200,"description":"The text to wait for."},"timeout_s":{"type":"integer","minimum":1,"maximum":30,"description":"Seconds to wait, 1 to 30; default 10."},"gone":{"type":"boolean","description":"Wait for the text to disappear; default false."}},"required":["text"],"additionalProperties":false}},"set_value":{"description":"Set the value of the slider, spin button, combo box, list, select or editable text at screen coordinates x,y. Returns JSON {ok, role, name, value_after, changed, focused}.","destination":"internal:computer","input_schema":{"type":"object","properties":{"x":{"type":"integer","description":"Horizontal pixel position."},"y":{"type":"integer","description":"Vertical pixel position."},"value":{"type":"string","description":"The value: a number, an option name or text; at most 4096 bytes."}},"required":["x","y","value"],"additionalProperties":false}},"ui_tree":{"description":"Return the accessibility tree of the desktop as a flat numbered list: [n] role \"name\" = value {states} @x,y,w,h. Read the screen with this before you click, and click the centre of an element's bounds. Prefer it to screenshot.","destination":"internal:computer","input_schema":{"type":"object","properties":{},"required":[],"additionalProperties":false}},"screenshot":{"description":"Capture the screen as an image.","destination":"internal:computer","input_schema":{"type":"object","properties":{},"required":[],"additionalProperties":false}},"install_packages":{"description":"Install Debian packages (apt) in your VM. The user approves every install on a card. Only what the task needs.","destination":"internal:computer","input_schema":{"type":"object","properties":{"packages":{"type":"array","items":{"type":"string","pattern":"^[a-z0-9][a-z0-9+.-]{1,62}$"},"minItems":1,"maxItems":10,"uniqueItems":true,"description":"Debian package names to install, in order."}},"required":["packages"],"additionalProperties":false}},"start_program":{"description":"Start a command that keeps running after this call returns: a server, a daemon or a long job (a build, a large download). The platform may ask the user to approve it. It runs until it exits, you call stop_program, or the VM sleeps when your task ends; set keep_awake_minutes only if it must outlive the task (you then get a check-in task and answer with keep_program_awake or stop_program). If it listens, use a loopback TCP port in 41000-48999; unix domain sockets do not work. It does not restart after a VM reset.","destination":"internal:computer","input_schema":{"type":"object","properties":{"name":{"type":"string","pattern":"^[a-z0-9][a-z0-9_-]{0,31}$","description":"A new name for the program; one name per running program."},"command":{"type":"string","minLength":1,"maxLength":4096,"description":"The shell command to run in the background."},"display":{"type":"boolean","description":"Set true to give the program a hidden display of its own, separate from your desktop. Omit for none."},"desktop":{"type":"boolean","description":"Set true to run the program on your real desktop so its windows stay visible after this call ends. Needs the user approval; cannot be combined with display. Omit for none."},"keep_awake_minutes":{"type":"integer","minimum":10,"description":"Minutes until the first check on whether the program still needs the VM awake. Omit to keep the VM awake only while you have an unfinished task."}},"required":["name","command"],"additionalProperties":false}},"list_programs":{"description":"List your background programs with their name and state: running, exited or failed.","destination":"internal:computer","input_schema":{"type":"object","properties":{},"required":[],"additionalProperties":false}},"program_logs":{"description":"Return the most recent output lines of a background program, running or stopped.","destination":"internal:computer","input_schema":{"type":"object","properties":{"name":{"type":"string","pattern":"^[a-z0-9][a-z0-9_-]{0,31}$","description":"Name of the program, as given to start_program."},"tail_lines":{"type":"integer","minimum":1,"maximum":1000,"description":"Lines to return from the end, 1 to 1000; default 200."}},"required":["name"],"additionalProperties":false}},"stop_program":{"description":"Stop a background program you started.","destination":"internal:computer","input_schema":{"type":"object","properties":{"name":{"type":"string","pattern":"^[a-z0-9][a-z0-9_-]{0,31}$","description":"Name of the program, as given to start_program."}},"required":["name"],"additionalProperties":false}},"keep_program_awake":{"description":"Keep a background program awake: answer to the check that asks whether it still needs the VM awake. Sets the next check minutes from now; the platform refuses minutes outside its bounds (by default 10 to 1440). To end the program use stop_program instead.","destination":"internal:computer","input_schema":{"type":"object","properties":{"name":{"type":"string","pattern":"^[a-z0-9][a-z0-9_-]{0,31}$","description":"Name of the program, as given to start_program."},"minutes":{"type":"integer","minimum":10,"description":"Minutes until the next check."}},"required":["name","minutes"],"additionalProperties":false}},"wake_when":{"description":"Ask to be woken later with a new task that carries your note. With program, you are woken when that background program no longer runs; without it, when the timeout passes. Use list_wakes to see your wakes and cancel_wake to drop one.","destination":"internal:computer","input_schema":{"type":"object","properties":{"note":{"type":"string","minLength":1,"maxLength":500,"description":"What to do when woken."},"timeout_minutes":{"type":"integer","minimum":1,"description":"Minutes until the wake times out; default 60. The platform refuses more than 240."},"program":{"type":"string","pattern":"^[a-z0-9][a-z0-9_-]{0,31}$","description":"Wake when this program, as named to start_program, no longer runs."}},"required":["note"],"additionalProperties":false}},"list_wakes":{"description":"List your pending wakes with their id, note and trigger.","destination":"internal:computer","input_schema":{"type":"object","properties":{},"required":[],"additionalProperties":false}},"cancel_wake":{"description":"Cancel a pending wake.","destination":"internal:computer","input_schema":{"type":"object","properties":{"wake_id":{"type":"string","minLength":1,"description":"Id of the wake, as list_wakes gives it."}},"required":["wake_id"],"additionalProperties":false}}}}$json$::jsonb;
  computer_risk constant jsonb := $json${"move":"write-reversible","click":"write-reversible","type":"write-reversible","key":"write-reversible","scroll":"write-reversible","exec":"write-reversible","exec_root":"write-irreversible","wait_for":"read","set_value":"write-reversible","ui_tree":"read","screenshot":"read","install_packages":"write-irreversible","start_program":"write-irreversible","list_programs":"read","program_logs":"read","stop_program":"write-reversible","keep_program_awake":"write-reversible","wake_when":"write-reversible","list_wakes":"read","cancel_wake":"write-reversible"}$json$::jsonb;
BEGIN
  IF EXISTS (
    SELECT 1 FROM tools.tool_version v
    WHERE v.tool_id = 'computer' AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM computer_schema
        OR v.description IS DISTINCT FROM computer_description
        OR v.risk_classes IS DISTINCT FROM computer_risk)
  ) THEN
    ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable;
    UPDATE tools.tool_version v
    SET schema = computer_schema, description = computer_description, risk_classes = computer_risk
    WHERE v.tool_id = 'computer' AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM computer_schema
        OR v.description IS DISTINCT FROM computer_description
        OR v.risk_classes IS DISTINCT FROM computer_risk);
    ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable;
  END IF;
END
$$;

DO $$
DECLARE
  skills_description constant text := $desc$Load the full instructions of one of your skills by its key (read), or draft a new skill or a change to one for the user to review (propose). Your skills are listed in your environment.$desc$;
  skills_schema constant jsonb := $json${"allowed_domains":["internal:skills"],"actions":{"read":{"description":"Load the full instructions of one of your skills by its key.","destination":"internal:skills","input_schema":{"type":"object","properties":{"name":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,63}$","description":"Key of one of your skills."}},"required":["name"],"additionalProperties":false}},"propose":{"description":"Draft a new skill, or a change to one of yours (kind update), for the user to review; nothing changes until they accept. Call it before your final reply when the user corrected how you work or you found a procedure worth repeating. Only in a task the user gave you directly.","destination":"internal:skills","input_schema":{"type":"object","properties":{"key":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,63}$","description":"Key of the skill: a new key for kind new, the key of an existing skill for kind update."},"name":{"type":"string","minLength":1,"maxLength":64,"description":"Short name of the skill."},"description":{"type":"string","minLength":1,"maxLength":300,"description":"One sentence on when to use the skill."},"instructions":{"type":"string","minLength":1,"maxLength":16000,"description":"The full instructions of the skill."},"kind":{"type":"string","enum":["new","update"],"description":"new for a new skill, update for a change to an existing one."}},"required":["key","name","description","instructions","kind"],"additionalProperties":false}}}}$json$::jsonb;
  skills_risk constant jsonb := $json${"read":"read","propose":"write-reversible"}$json$::jsonb;
BEGIN
  IF EXISTS (
    SELECT 1 FROM tools.tool_version v
    WHERE v.tool_id = 'skills' AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM skills_schema
        OR v.description IS DISTINCT FROM skills_description
        OR v.risk_classes IS DISTINCT FROM skills_risk)
  ) THEN
    ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable;
    UPDATE tools.tool_version v
    SET schema = skills_schema, description = skills_description, risk_classes = skills_risk
    WHERE v.tool_id = 'skills' AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM skills_schema
        OR v.description IS DISTINCT FROM skills_description
        OR v.risk_classes IS DISTINCT FROM skills_risk);
    ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable;
  END IF;
END
$$;

ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '', true);

-- 2. Backfill of spec.tools.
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
CREATE OR REPLACE FUNCTION pg_temp.lacks_propose(entry jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE
AS $$
  SELECT entry ->> 'tool_id' = 'skills' AND entry ->> 'version' = '1'
    AND jsonb_typeof(entry -> 'actions') = 'array'
    AND NOT (entry -> 'actions') ? 'propose'
$$;

ALTER TABLE registry.agent NO FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition NO FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.deployment NO FORCE ROW LEVEL SECURITY;

DROP TABLE IF EXISTS pg_temp.skills_propose_backfill;
CREATE TEMP TABLE skills_propose_backfill AS
SELECT a.id AS agent_id, a.owner_id, a.active_definition_version AS old_version,
       (SELECT max(m.version) FROM registry.agent_definition m WHERE m.agent_id = a.id) + 1
         AS new_version,
       d.spec || jsonb_build_object('tools', (
         SELECT jsonb_agg(
                  CASE WHEN pg_temp.lacks_propose(e.entry)
                       THEN e.entry || jsonb_build_object(
                         'actions', (e.entry -> 'actions') || '["propose"]'::jsonb)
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
      WHERE pg_temp.lacks_propose(t.entry));

INSERT INTO registry.agent_definition (agent_id, version, spec, created_at, created_by, risky)
SELECT b.agent_id, b.new_version, b.new_spec, now(), 'migration:0157_guidance_round2_seeds', true
  FROM pg_temp.skills_propose_backfill b;

INSERT INTO registry.deployment
  (id, agent_id, owner_id, version, kind, previous_version, eval_status, deployed_by)
SELECT pg_temp.backfill_ulid(), b.agent_id, b.owner_id, b.new_version, 'deploy', b.old_version,
       'acknowledged_unevaluated', 'migration:0157_guidance_round2_seeds'
  FROM pg_temp.skills_propose_backfill b;

UPDATE registry.agent a SET active_definition_version = b.new_version
  FROM pg_temp.skills_propose_backfill b
 WHERE a.id = b.agent_id;

DROP TABLE pg_temp.skills_propose_backfill;
DROP FUNCTION pg_temp.lacks_propose(jsonb);
DROP FUNCTION pg_temp.backfill_ulid();

ALTER TABLE registry.deployment FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent FORCE ROW LEVEL SECURITY;
