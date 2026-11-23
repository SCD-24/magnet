-- Owning component: operational-store (schemas tools, runtime, policy, registry; additive, idempotent).
-- The web-reach bundle: two new first-party tools, one new `computer` action and one new built-in
-- skill key.
-- 1. Seeds `resolve_link` and `linkedin_jobs` as global catalogue rows with an approved version 1,
--    as 0188 does for `memory`, and updates the `computer` version 1 row for its new action
--    `read_page` (risk class read), as 0153 and 0174 do. Each row must equal its entry of
--    FIRST_PARTY_TOOL_SEEDS in packages/api-contract/src/first-party-tools.ts.
-- 2. Widens the user_tool_defaults tool_id CHECK, the first-party grant and default-rule policies
--    and registry.purge_agent to name the two new tools. Each is copied from its latest definition
--    (0188) with only the tool list changed.
-- 3. Replaces runtime.user_skills_builtin_keys (0221) with its keys plus 'web-reach'. BUILTIN_SKILL_KEYS
--    in packages/api-contract/src/skills.ts must match it. A custom skill that already holds the key
--    is renamed first, by the rules of 0221.
-- 4. Backfill, as 0219 and 0153, because DEFAULT_AGENT_TOOLS now lists the two tools and `read_page`:
--    every agent, archived ones included, whose active definition lacks `resolve_link` or
--    `linkedin_jobs`, or lists `computer` version 1 with `exec` but not `read_page`, gets a new
--    definition version at max(version) + 1: the active spec with the missing tool entries appended
--    and `read_page` appended to that computer entry, every other key kept. An agent whose computer
--    entry has no `exec` keeps it as it is. risky is true; a registry.deployment row records it and
--    active_definition_version moves to it. Then every agent whose active definition lists
--    `resolve_link` or `linkedin_jobs` gets the allow grant syncFirstPartyGrants adds, kept as is
--    when a grant of any mode exists. Old definition versions are never touched. Tasks pin their own
--    definition version, so a running task keeps the version it started on.
-- On a lock timeout or a deadlock error nothing has changed; run the migration again.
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
    'computer',
    'computer',
    $d$You have your own Linux desktop VM. Prefer exec and ui_tree to act and read state; use screenshot to see the screen or verify an outcome. Use move, click, type, key and scroll only when exec cannot do it. Use ui_tree first and click at the center of an element's bounds; take screenshots only to verify visually. ui_tree returns a compact flat numbered list: [n] role "name" = value {states} @x,y,w,h. move, click, type, key, scroll and set_value return JSON {changed, focused}: changed says whether the screen changed (null when unknown); focused is the focused element {window_title, role, name, value?} or null. wait_for returns JSON {found, waited_ms, match?}. exec stops when its command ends; use start_program for a server or daemon that must keep running, then list_programs, program_logs and stop_program; keep_program_awake answers the check that asks whether a program started with keep_awake_minutes still needs the VM awake. wake_when asks to be woken later with a note, at a timeout or when a program stops; list_wakes and cancel_wake manage pending wakes. exec_root runs a command as root, only when the user has allowed root for you; use it only for system changes exec cannot make. exec takes cwd, safe and net options; run_job runs one bounded command in the background.$d$,
    $json${"allowed_domains":["internal:computer"],"actions":{"move":{"description":"Move the mouse pointer to screen coordinates.","destination":"internal:computer","input_schema":{"type":"object","properties":{"x":{"type":"integer","description":"Horizontal pixel position."},"y":{"type":"integer","description":"Vertical pixel position."}},"required":["x","y"],"additionalProperties":false}},"click":{"description":"Click a mouse button, optionally at screen coordinates x,y (both required together). Prefer this over move+click.","destination":"internal:computer","input_schema":{"type":"object","properties":{"button":{"type":"string","description":"Mouse button: 1 left, 2 middle, 3 right."},"x":{"type":"integer","description":"Horizontal pixel position; give with y."},"y":{"type":"integer","description":"Vertical pixel position; give with x."}},"required":["button"],"additionalProperties":false}},"type":{"description":"Type text into the focused window.","destination":"internal:computer","input_schema":{"type":"object","properties":{"text":{"type":"string","description":"The text to type."}},"required":["text"],"additionalProperties":false}},"key":{"description":"Press a key or key combination.","destination":"internal:computer","input_schema":{"type":"object","properties":{"combo":{"type":"string","description":"Key combination, for example ctrl+l."}},"required":["combo"],"additionalProperties":false}},"scroll":{"description":"Scroll at the current pointer position, or at x,y when both are given.","destination":"internal:computer","input_schema":{"type":"object","properties":{"direction":{"type":"string","description":"One of up, down, left, right."},"amount":{"type":"integer","minimum":1,"maximum":20,"description":"Wheel notches to scroll, 1 to 20; default 1."},"x":{"type":"integer","description":"Horizontal pixel position; give with y."},"y":{"type":"integer","description":"Vertical pixel position; give with x."}},"required":["direction"],"additionalProperties":false}},"exec":{"description":"Run a shell command in your VM and wait for it. Returns its exit code, stdout and stderr. Past timeout_s it is killed and the result says TIMED OUT. Each call is a fresh shell in your home folder. For anything that must keep running or needs more than 600 seconds, use start_program. Optional: cwd runs it in a folder of your home, safe runs it with no network on a throwaway copy of cwd, and net: 'registries' lets it install dependencies from the public package registries.","destination":"internal:computer","input_schema":{"type":"object","properties":{"command":{"type":"string","description":"The shell command to run."},"timeout_s":{"type":"integer","minimum":1,"maximum":600,"description":"Seconds before the command is killed, 1 to 600: what the command needs plus a margin."},"cwd":{"type":"string","pattern":"^~/","maxLength":1026,"description":"A folder in your home to run in, starting with ~/."},"safe":{"type":"boolean","description":"Run with no network on a throwaway copy of cwd: changes to the folder are discarded and listed in the result. Needs cwd; not with net."},"net":{"type":"string","enum":["registries"],"description":"Install dependencies from the public package registries with no stored secret. Needs cwd; not with safe."}},"required":["command","timeout_s"],"additionalProperties":false}},"exec_root":{"description":"Run a shell command as root in your VM and return its output, for system changes such as dpkg -i or apt tools. Only available when the user has allowed root for you; every use needs the user's approval unless they skip approvals. Its network access is limited to apt mirrors, so download files with exec first.","destination":"internal:computer","input_schema":{"type":"object","properties":{"command":{"type":"string","description":"The shell command to run as root."},"timeout_s":{"type":"integer","minimum":1,"maximum":600,"description":"Seconds before the command is killed, 1 to 600: what the command needs plus a margin."}},"required":["command","timeout_s"],"additionalProperties":false}},"wait_for":{"description":"Wait until text appears in a node name, node value or window title, or, with gone, until it no longer appears. Returns JSON {found, waited_ms, match?: {role, name, bounds: [x, y, w, h]}}; found is false when the timeout passes.","destination":"internal:computer","input_schema":{"type":"object","properties":{"text":{"type":"string","minLength":1,"maxLength":200,"description":"The text to wait for."},"timeout_s":{"type":"integer","minimum":1,"maximum":30,"description":"Seconds to wait, 1 to 30; default 10."},"gone":{"type":"boolean","description":"Wait for the text to disappear; default false."}},"required":["text"],"additionalProperties":false}},"set_value":{"description":"Set the value of the slider, spin button, combo box, list, select or editable text at screen coordinates x,y. Returns JSON {ok, role, name, value_after, changed, focused}.","destination":"internal:computer","input_schema":{"type":"object","properties":{"x":{"type":"integer","description":"Horizontal pixel position."},"y":{"type":"integer","description":"Vertical pixel position."},"value":{"type":"string","description":"The value: a number, an option name or text; at most 4096 bytes."}},"required":["x","y","value"],"additionalProperties":false}},"ui_tree":{"description":"Return the accessibility tree of the desktop as a flat numbered list: [n] role \"name\" = value {states} @x,y,w,h. Read the screen with this before you click, and click the centre of an element's bounds. Prefer it to screenshot.","destination":"internal:computer","input_schema":{"type":"object","properties":{},"required":[],"additionalProperties":false}},"screenshot":{"description":"Capture the screen as an image.","destination":"internal:computer","input_schema":{"type":"object","properties":{},"required":[],"additionalProperties":false}},"install_packages":{"description":"Install Debian packages (apt) in your VM. The user approves every install on a card. Only what the task needs.","destination":"internal:computer","input_schema":{"type":"object","properties":{"packages":{"type":"array","items":{"type":"string","pattern":"^[a-z0-9][a-z0-9+.-]{1,62}$"},"minItems":1,"maxItems":10,"uniqueItems":true,"description":"Debian package names to install, in order."}},"required":["packages"],"additionalProperties":false}},"start_program":{"description":"Start a command that keeps running after this call returns: a server, a daemon or a long job (a build, a large download). The platform may ask the user to approve it. It runs until it exits, you call stop_program, or the VM sleeps when your task ends; set keep_awake_minutes only if it must outlive the task (you then get a check-in task and answer with keep_program_awake or stop_program). If it listens, use a loopback TCP port in 41000-48999; unix domain sockets do not work. It comes back after a restart of the computer; if it did not, start the same program again in the task the platform wakes you with.","destination":"internal:computer","input_schema":{"type":"object","properties":{"name":{"type":"string","pattern":"^[a-z0-9][a-z0-9_-]{0,31}$","description":"A new name for the program; one name per running program."},"command":{"type":"string","minLength":1,"maxLength":4096,"description":"The shell command to run in the background."},"display":{"type":"boolean","description":"Set true to give the program a hidden display of its own, separate from your desktop. Omit for none."},"desktop":{"type":"boolean","description":"Set true to run the program on your real desktop so its windows stay visible after this call ends. Needs the user approval, except when you start again, unchanged, a program you had running before a computer restart in the task the platform wakes you with; cannot be combined with display. Omit for none."},"keep_awake_minutes":{"type":"integer","minimum":10,"description":"Minutes until the first check on whether the program still needs the VM awake. Omit to keep the VM awake only while you have an unfinished task."}},"required":["name","command"],"additionalProperties":false}},"list_programs":{"description":"List your background programs with their name and state: running, exited or failed.","destination":"internal:computer","input_schema":{"type":"object","properties":{},"required":[],"additionalProperties":false}},"program_logs":{"description":"Return the most recent output lines of a background program, running or stopped.","destination":"internal:computer","input_schema":{"type":"object","properties":{"name":{"type":"string","pattern":"^[a-z0-9][a-z0-9_-]{0,31}$","description":"Name of the program, as given to start_program."},"tail_lines":{"type":"integer","minimum":1,"maximum":1000,"description":"Lines to return from the end, 1 to 1000; default 200."}},"required":["name"],"additionalProperties":false}},"stop_program":{"description":"Stop a background program you started.","destination":"internal:computer","input_schema":{"type":"object","properties":{"name":{"type":"string","pattern":"^[a-z0-9][a-z0-9_-]{0,31}$","description":"Name of the program, as given to start_program."}},"required":["name"],"additionalProperties":false}},"keep_program_awake":{"description":"Keep a background program awake: answer to the check that asks whether it still needs the VM awake. Sets the next check minutes from now; the platform refuses minutes outside its bounds (by default 10 to 1440). To end the program use stop_program instead.","destination":"internal:computer","input_schema":{"type":"object","properties":{"name":{"type":"string","pattern":"^[a-z0-9][a-z0-9_-]{0,31}$","description":"Name of the program, as given to start_program."},"minutes":{"type":"integer","minimum":10,"description":"Minutes until the next check."}},"required":["name","minutes"],"additionalProperties":false}},"wake_when":{"description":"Ask to be woken later with a new task that carries your note. With program, you are woken when that background program no longer runs; without it, when the timeout passes. Use list_wakes to see your wakes and cancel_wake to drop one.","destination":"internal:computer","input_schema":{"type":"object","properties":{"note":{"type":"string","minLength":1,"maxLength":500,"description":"What to do when woken."},"timeout_minutes":{"type":"integer","minimum":1,"description":"Minutes until the wake times out; default 60. The platform refuses more than 240."},"program":{"type":"string","pattern":"^[a-z0-9][a-z0-9_-]{0,31}$","description":"Wake when this program, as named to start_program, no longer runs."}},"required":["note"],"additionalProperties":false}},"list_wakes":{"description":"List your pending wakes with their id, note and trigger.","destination":"internal:computer","input_schema":{"type":"object","properties":{},"required":[],"additionalProperties":false}},"cancel_wake":{"description":"Cancel a pending wake.","destination":"internal:computer","input_schema":{"type":"object","properties":{"wake_id":{"type":"string","minLength":1,"description":"Id of the wake, as list_wakes gives it."}},"required":["wake_id"],"additionalProperties":false}},"run_job":{"description":"Start one bounded command in the background, such as a long build or test run. It is stopped after minutes. It has no network unless net is 'registries', and no display. It keeps the computer awake for its time and is never started again after a restart. list_programs, program_logs, stop_program and wake_when see it by its name.","destination":"internal:computer","input_schema":{"type":"object","properties":{"name":{"type":"string","pattern":"^[a-z0-9][a-z0-9_-]{0,31}$","description":"A new name for the job; one name per running program or job."},"command":{"type":"string","minLength":1,"maxLength":4096,"description":"The shell command to run in the background."},"minutes":{"type":"integer","minimum":1,"maximum":120,"description":"Minutes before the job is stopped, 1 to 120; default 30."},"cwd":{"type":"string","pattern":"^~/","maxLength":1026,"description":"A folder in your home to run in, starting with ~/."},"net":{"type":"string","enum":["registries"],"description":"Install dependencies from the public package registries with no stored secret. Needs cwd; not with safe."}},"required":["name","command"],"additionalProperties":false}},"read_page":{"description":"Open a web page in your desktop browser and return a window of its readable text. Use it for pages web_fetch cannot read. Set use_login to read with the signed-in browser profile; default false.","destination":"internal:computer","input_schema":{"type":"object","properties":{"url":{"type":"string","description":"Absolute http or https URL to open."},"offset":{"type":"integer","minimum":0,"description":"First character of the text to return. Default 0."},"max_chars":{"type":"integer","minimum":1,"maximum":8000,"description":"Most characters to return. Default 6000."},"use_login":{"type":"boolean","default":false,"description":"Read with the signed-in browser profile. Default false."}},"required":["url"],"additionalProperties":false}}}}$json$::jsonb,
    $json${"move":"write-reversible","click":"write-reversible","type":"write-reversible","key":"write-reversible","scroll":"write-reversible","exec":"write-reversible","exec_root":"write-irreversible","wait_for":"read","set_value":"write-reversible","ui_tree":"read","screenshot":"read","install_packages":"write-irreversible","start_program":"write-irreversible","list_programs":"read","program_logs":"read","stop_program":"write-reversible","keep_program_awake":"write-reversible","wake_when":"write-reversible","list_wakes":"read","cancel_wake":"write-reversible","run_job":"write-reversible","read_page":"read"}$json$::jsonb
  ),
  (
    'resolve_link',
    'resolve_link',
    $d$Resolve a URL to its final target without following cross-host redirects.$d$,
    $json${"allowed_domains":["*"],"actions":{"resolve":{"description":"GET one URL and return the final target without following a redirect to another host. Parses the LinkedIn lnkd.in interstitial to the link it points at.","destination_arg":"url","max_redirects":3,"input_schema":{"type":"object","properties":{"url":{"type":"string","description":"Absolute http or https URL to resolve."}},"required":["url"],"additionalProperties":false}}}}$json$::jsonb,
    $json${"resolve":"read"}$json$::jsonb
  ),
  (
    'linkedin_jobs',
    'linkedin_jobs',
    $d$Search and read public LinkedIn job postings.$d$,
    $json${"allowed_domains":["www.linkedin.com"],"actions":{"search":{"description":"Search public LinkedIn job postings and return title, company, location and URL.","destination":"https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search","input_schema":{"type":"object","properties":{"keywords":{"type":"string","description":"Job title or skills to search for."},"location":{"type":"string","description":"Place to search in."},"limit":{"type":"integer","minimum":1,"maximum":25,"description":"Most results to return, 1 to 25."},"start":{"type":"integer","minimum":0,"description":"Result offset to start from, for paging. Default 0."}},"required":["keywords"],"additionalProperties":false}},"read":{"description":"Read one public LinkedIn job posting by URL or job id and return its text.","destination":"https://www.linkedin.com/jobs-guest/jobs/api/jobPosting","input_schema":{"type":"object","properties":{"job_url":{"type":"string","description":"A LinkedIn job URL (https://www.linkedin.com/jobs/view/<id> or the slugged form) or the numeric job id."}},"required":["job_url"],"additionalProperties":false}}}}$json$::jsonb,
    $json${"search":"read","read":"read"}$json$::jsonb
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


-- 2. user_tool_defaults CHECK, as 0188 section 2.
ALTER TABLE runtime.user_tool_defaults DROP CONSTRAINT IF EXISTS user_tool_defaults_tool_id_check;
ALTER TABLE runtime.user_tool_defaults ADD CONSTRAINT user_tool_defaults_tool_id_check
  CHECK (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory', 'resolve_link', 'linkedin_jobs'));

-- Grant policies, as 0188 with 'resolve_link' and 'linkedin_jobs' in the first-party list. ALTER POLICY keeps the names and
-- RESTRICTIVE kind.
ALTER POLICY registry_first_party_insert ON policy."grant"
  WITH CHECK (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory', 'resolve_link', 'linkedin_jobs')
    OR policy.registry_tool_visible(tool_id, user_id))
    AND mode = 'allow' AND limits IS NULL);

ALTER POLICY registry_first_party_delete ON policy."grant"
  USING (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory', 'resolve_link', 'linkedin_jobs')
    OR policy.registry_tool_visible(tool_id, user_id)));

-- Default-rule policies and purge, as 0178 with 'resolve_link' and 'linkedin_jobs' in the first-party list.
ALTER POLICY registry_default_rule_insert ON policy.policy_rule
  WITH CHECK (scope = 'agent' AND scope_ref IS NOT NULL
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND ((mode = 'ask' AND always_ask AND conditions IN (
        '{"tool_ref":"files@*:delete"}'::jsonb, '{"tool_ref":"routines@*:delete"}'::jsonb,
        '{"tool_ref":"computer@*:start_program"}'::jsonb))
      OR (((mode = 'ask' AND always_ask) OR mode = 'deny')
        AND policy.registry_rule_tool_id(conditions)
          NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory', 'resolve_link', 'linkedin_jobs')
        AND policy.registry_tool_visible(policy.registry_rule_tool_id(conditions), user_id))));

ALTER POLICY registry_default_rule_delete ON policy.policy_rule
  USING (scope = 'agent' AND scope_ref IS NOT NULL
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND ((mode = 'ask' AND always_ask AND conditions IN (
        '{"tool_ref":"files@*:delete"}'::jsonb, '{"tool_ref":"routines@*:delete"}'::jsonb,
        '{"tool_ref":"computer@*:start_program"}'::jsonb))
      OR (((mode = 'ask' AND always_ask) OR mode = 'deny')
        AND policy.registry_rule_tool_id(conditions)
          NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory', 'resolve_link', 'linkedin_jobs')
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
            NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory', 'resolve_link', 'linkedin_jobs')));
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

-- 3. Built-in skill key: user_skills_builtin_keys, as 0221 with 'web-reach' as the eighteenth key.
DROP TABLE IF EXISTS pg_temp.skill_key_rename;
CREATE TEMP TABLE skill_key_rename (
  user_id public.ulid NOT NULL,
  old_key text NOT NULL,
  new_key text NOT NULL,
  PRIMARY KEY (user_id, old_key)
) ON COMMIT DROP;

DO $$
DECLARE
  new_keys constant text[] := ARRAY['web-reach'];
  clash record;
  candidate text;
  n integer;
BEGIN
  ALTER TABLE runtime.user_skills NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_version NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_proposal NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_setting NO FORCE ROW LEVEL SECURITY;

  FOR clash IN
    SELECT s.user_id, s.key
    FROM runtime.user_skills s
    WHERE NOT s.builtin AND s.key = ANY (new_keys)
    UNION
    SELECT d.user_id, d.key
    FROM (
      SELECT user_id, key FROM runtime.skill_version
      UNION ALL
      SELECT user_id, key FROM runtime.skill_proposal
      UNION ALL
      SELECT user_id, skill_key FROM runtime.skill_setting
    ) d
    WHERE d.key = ANY (new_keys)
      AND NOT EXISTS (
        SELECT 1 FROM runtime.user_skills s WHERE s.user_id = d.user_id AND s.key = d.key
      )
  LOOP
    n := 1;
    LOOP
      candidate := clash.key || '-custom' || CASE WHEN n = 1 THEN '' ELSE '-' || n END;
      EXIT WHEN NOT EXISTS (
        SELECT 1 FROM runtime.user_skills WHERE user_id = clash.user_id AND key = candidate
        UNION ALL
        SELECT 1 FROM runtime.skill_version WHERE user_id = clash.user_id AND key = candidate
        UNION ALL
        SELECT 1 FROM runtime.skill_proposal WHERE user_id = clash.user_id AND key = candidate
        UNION ALL
        SELECT 1 FROM runtime.skill_setting WHERE user_id = clash.user_id AND skill_key = candidate
      );
      n := n + 1;
    END LOOP;
    INSERT INTO skill_key_rename (user_id, old_key, new_key)
    VALUES (clash.user_id, clash.key, candidate);
    RAISE NOTICE 'skill key renamed: % -> % (user %)', clash.key, candidate, clash.user_id;
  END LOOP;

  -- Dependent rows first, user_skills last.
  UPDATE runtime.skill_version v SET key = m.new_key
  FROM skill_key_rename m
  WHERE v.user_id = m.user_id AND v.key = m.old_key;
  UPDATE runtime.skill_proposal p SET key = m.new_key
  FROM skill_key_rename m
  WHERE p.user_id = m.user_id AND p.key = m.old_key;
  UPDATE runtime.skill_setting t SET skill_key = m.new_key
  FROM skill_key_rename m
  WHERE t.user_id = m.user_id AND t.skill_key = m.old_key;
  UPDATE runtime.user_skills s SET key = m.new_key
  FROM skill_key_rename m
  WHERE s.user_id = m.user_id AND s.key = m.old_key;

  ALTER TABLE runtime.user_skills FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_version FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_proposal FORCE ROW LEVEL SECURITY;
  ALTER TABLE runtime.skill_setting FORCE ROW LEVEL SECURITY;
END
$$;

ALTER TABLE runtime.user_skills DROP CONSTRAINT IF EXISTS user_skills_builtin_keys;
ALTER TABLE runtime.user_skills ADD CONSTRAINT user_skills_builtin_keys CHECK (
  builtin = (key IN (
    'install-non-debian-app',
    'share-screenshot-or-file',
    'web-research',
    'report-from-files',
    'check-before-done',
    'dev-workflow',
    'dev-after-pr',
    'dev-setup',
    'dev-map',
    'dev-plan',
    'dev-implement',
    'dev-tests',
    'dev-review',
    'dev-debug',
    'dev-standards',
    'dev-test-health',
    'dev-frontend-design',
    'web-reach'
  ))
);

-- 4. Backfill of spec.tools and grants. As 0219: FORCE RLS is lifted only for the backfill (the
--    migrator has no app.user_id) on the four tables written or read here, and restored in this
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

-- True for the computer entry that gets `read_page`.
CREATE OR REPLACE FUNCTION pg_temp.lacks_read_page(entry jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE
AS $$
  SELECT entry ->> 'tool_id' = 'computer' AND entry ->> 'version' = '1'
    AND jsonb_typeof(entry -> 'actions') = 'array'
    AND (entry -> 'actions') ? 'exec'
    AND NOT (entry -> 'actions') ? 'read_page'
$$;

-- True when `tools` (a jsonb array) has no entry for `p_tool`.
CREATE OR REPLACE FUNCTION pg_temp.lacks_tool(tools jsonb, p_tool text) RETURNS boolean
LANGUAGE sql IMMUTABLE
AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(tools) AS e WHERE e ->> 'tool_id' = p_tool)
$$;

ALTER TABLE registry.agent NO FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition NO FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.deployment NO FORCE ROW LEVEL SECURITY;
ALTER TABLE policy."grant" NO FORCE ROW LEVEL SECURITY;

DROP TABLE IF EXISTS pg_temp.web_reach_backfill;
CREATE TEMP TABLE web_reach_backfill AS
SELECT x.agent_id, x.owner_id, x.old_version, x.new_version,
       x.spec || jsonb_build_object('tools',
         (SELECT coalesce(jsonb_agg(
                  CASE WHEN pg_temp.lacks_read_page(e.entry)
                       THEN e.entry || jsonb_build_object(
                         'actions', (e.entry -> 'actions') || '["read_page"]'::jsonb)
                       ELSE e.entry END
                  ORDER BY e.ord), '[]'::jsonb)
            FROM jsonb_array_elements(x.tools) WITH ORDINALITY AS e(entry, ord))
         || CASE WHEN pg_temp.lacks_tool(x.tools, 'resolve_link')
                 THEN jsonb_build_array(jsonb_build_object(
                   'tool_id', 'resolve_link', 'version', 1, 'actions', jsonb_build_array('resolve')))
                 ELSE '[]'::jsonb END
         || CASE WHEN pg_temp.lacks_tool(x.tools, 'linkedin_jobs')
                 THEN jsonb_build_array(jsonb_build_object(
                   'tool_id', 'linkedin_jobs', 'version', 1,
                   'actions', jsonb_build_array('search', 'read')))
                 ELSE '[]'::jsonb END)
         AS new_spec
  FROM (
    SELECT a.id AS agent_id, a.owner_id, a.active_definition_version AS old_version,
           (SELECT max(m.version) FROM registry.agent_definition m WHERE m.agent_id = a.id) + 1
             AS new_version,
           d.spec,
           CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
                ELSE '[]'::jsonb END AS tools
      FROM registry.agent a
      JOIN registry.agent_definition d
        ON d.agent_id = a.id AND d.version = a.active_definition_version
     WHERE jsonb_typeof(d.spec) = 'object'
  ) x
 WHERE pg_temp.lacks_tool(x.tools, 'resolve_link')
    OR pg_temp.lacks_tool(x.tools, 'linkedin_jobs')
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(x.tools) AS t(entry)
                WHERE pg_temp.lacks_read_page(t.entry));

INSERT INTO registry.agent_definition (agent_id, version, spec, created_at, created_by, risky)
SELECT b.agent_id, b.new_version, b.new_spec, now(), 'migration:0222_web_reach_tools', true
  FROM pg_temp.web_reach_backfill b;

INSERT INTO registry.deployment
  (id, agent_id, owner_id, version, kind, previous_version, eval_status, deployed_by)
SELECT pg_temp.backfill_ulid(), b.agent_id, b.owner_id, b.new_version, 'deploy', b.old_version,
       'acknowledged_unevaluated', 'migration:0222_web_reach_tools'
  FROM pg_temp.web_reach_backfill b;

UPDATE registry.agent a SET active_definition_version = b.new_version
  FROM pg_temp.web_reach_backfill b
 WHERE a.id = b.agent_id;

DO $$
DECLARE
  v_agents bigint;
  v_grants bigint;
BEGIN
  SELECT count(*) INTO v_agents FROM pg_temp.web_reach_backfill;
  INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id)
  SELECT a.id, t.tool_id, 'allow', a.owner_id
    FROM registry.agent a
    JOIN registry.agent_definition d
      ON d.agent_id = a.id AND d.version = a.active_definition_version
    CROSS JOIN (VALUES ('resolve_link'), ('linkedin_jobs')) AS t(tool_id)
   WHERE jsonb_typeof(d.spec) = 'object'
     AND NOT pg_temp.lacks_tool(
       CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
            ELSE '[]'::jsonb END, t.tool_id)
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_grants = ROW_COUNT;
  RAISE NOTICE '0222: web-reach tools added to % agents; % allow grants written', v_agents, v_grants;
END
$$;

DROP TABLE pg_temp.web_reach_backfill;
DROP FUNCTION pg_temp.lacks_tool(jsonb, text);
DROP FUNCTION pg_temp.lacks_read_page(jsonb);
DROP FUNCTION pg_temp.backfill_ulid();

ALTER TABLE policy."grant" FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.deployment FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent FORCE ROW LEVEL SECURITY;
