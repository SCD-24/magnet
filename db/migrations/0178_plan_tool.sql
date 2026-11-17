-- Owning component: operational-store (schemas tools, runtime, policy and registry; additive, idempotent).
-- Adds `plan` as the ninth first-party tool (organise a code change in a repository: the goal,
-- tasks in waves, checks, review and shipping). It is a setup-only tool: seeded and grantable, but
-- no new-agent default, so existing agents get no grant and nothing is backfilled.
-- 1. Seeds `plan` as a global catalogue row and approved version 1, as 0088 does for `rooms`. The
--    row must equal the `plan` entry of FIRST_PARTY_TOOL_SEEDS in
--    packages/api-contract/src/first-party-tools.ts.
-- 2. Widens the user_tool_defaults tool_id CHECK, the first-party grant and default-rule policies
--    and registry.purge_agent to name 'plan'. Each is copied from its latest definition (0088,
--    0101, 0112) with only the tool list changed.

-- 1. Seed. As 0088: the system user id is set and FORCE is lifted for the seed, then restored in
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
    'plan',
    'plan',
    'A plan is how you organise a code change in a repository: the goal, the tasks in waves, the checks, the review and the shipping. It is your record across tasks, so read it before you start and keep it current as you work.',
    $json${"allowed_domains":["internal:plan"],"actions":{"create":{"description":"Start a plan for a code change in one repository: the request, the goal and the tasks in waves. Returns the plan id and what to do next.","destination":"internal:plan","input_schema":{"type":"object","properties":{"repo":{"type":"string","minLength":1,"maxLength":500,"description":"The repository: a remote URL or a ~/ path on your computer."},"request":{"type":"string","minLength":1,"maxLength":4000,"description":"What the user asked for, in their words."},"goal":{"type":"string","minLength":1,"maxLength":4000,"description":"What the change achieves."},"out_of_scope":{"type":"string","minLength":1,"maxLength":4000,"description":"What the change leaves alone."},"assumptions":{"type":"string","minLength":1,"maxLength":4000,"description":"What the plan takes as given."},"impact":{"type":"string","minLength":1,"maxLength":4000,"description":"What else the change touches: callers, data, contracts."},"base_ref":{"type":"string","minLength":1,"maxLength":200,"description":"Branch or ref the work starts from."},"base_sha":{"type":"string","pattern":"^[0-9a-f]{40}$","description":"Full commit sha."},"branch":{"type":"string","minLength":1,"maxLength":200,"description":"Branch the work is done on."},"risk":{"type":"object","properties":{"deletes_data":{"type":"boolean"},"changes_public_contract":{"type":"boolean"},"changes_stored_format":{"type":"boolean"}},"additionalProperties":false,"description":"What the change puts at risk."},"tasks":{"type":"array","maxItems":40,"items":{"type":"object","properties":{"id":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,31}$","description":"Id of a task in the plan."},"wave":{"type":"integer","minimum":1,"maximum":8,"description":"Wave the task runs in; a wave starts when the one before it is verified."},"title":{"type":"string","minLength":1,"maxLength":200,"description":"Short title of the task."},"brief":{"type":"string","minLength":1,"maxLength":8000,"description":"What the task changes and how, for whoever does it."},"files":{"type":"array","maxItems":100,"items":{"type":"string","minLength":1,"maxLength":300},"description":"Files the task changes."},"shared_files":{"type":"array","maxItems":100,"items":{"type":"string","minLength":1,"maxLength":300},"description":"Files other tasks of the same wave also change."},"complexity":{"type":"string","enum":["low","medium","high"],"description":"How hard it is."},"done_when":{"type":"string","minLength":1,"maxLength":4000,"description":"How to tell the task is done."}},"required":["id","wave","title","brief","files","complexity","done_when"],"additionalProperties":false},"description":"The tasks, each in a wave."}},"required":["repo","request","goal"],"additionalProperties":false}},"show":{"description":"Read a plan: its summary, the next step, one task brief, the findings or the checks. Name the plan or the repo, never both.","destination":"internal:plan","input_schema":{"type":"object","properties":{"plan":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the plan."},"repo":{"type":"string","minLength":1,"maxLength":500,"description":"The repository: a remote URL or a ~/ path on your computer."},"view":{"type":"string","enum":["summary","next","brief","findings","checks"],"description":"What to show. Default summary."},"ids":{"type":"array","minItems":1,"maxItems":40,"items":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,31}$","description":"Id of a task in the plan."},"description":"Tasks to show, for the brief view."}},"required":[],"additionalProperties":false}},"update":{"description":"Change an open plan: its fields, or add, change, remove or reopen tasks. Returns the updated summary.","destination":"internal:plan","input_schema":{"type":"object","properties":{"plan":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the plan."},"goal":{"type":"string","minLength":1,"maxLength":4000,"description":"What the change achieves."},"out_of_scope":{"type":"string","minLength":1,"maxLength":4000,"description":"What the change leaves alone."},"assumptions":{"type":"string","minLength":1,"maxLength":4000,"description":"What the plan takes as given."},"impact":{"type":"string","minLength":1,"maxLength":4000,"description":"What else the change touches: callers, data, contracts."},"base_ref":{"type":"string","minLength":1,"maxLength":200,"description":"Branch or ref the work starts from."},"base_sha":{"type":"string","pattern":"^[0-9a-f]{40}$","description":"Full commit sha."},"branch":{"type":"string","minLength":1,"maxLength":200,"description":"Branch the work is done on."},"risk":{"type":"object","properties":{"deletes_data":{"type":"boolean"},"changes_public_contract":{"type":"boolean"},"changes_stored_format":{"type":"boolean"}},"additionalProperties":false,"description":"What the change puts at risk."},"remote":{"type":"string","minLength":1,"maxLength":500,"description":"The repository: a remote URL or a ~/ path on your computer."},"add_tasks":{"type":"array","maxItems":40,"items":{"type":"object","properties":{"id":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,31}$","description":"Id of a task in the plan."},"wave":{"type":"integer","minimum":1,"maximum":8,"description":"Wave the task runs in; a wave starts when the one before it is verified."},"title":{"type":"string","minLength":1,"maxLength":200,"description":"Short title of the task."},"brief":{"type":"string","minLength":1,"maxLength":8000,"description":"What the task changes and how, for whoever does it."},"files":{"type":"array","maxItems":100,"items":{"type":"string","minLength":1,"maxLength":300},"description":"Files the task changes."},"shared_files":{"type":"array","maxItems":100,"items":{"type":"string","minLength":1,"maxLength":300},"description":"Files other tasks of the same wave also change."},"complexity":{"type":"string","enum":["low","medium","high"],"description":"How hard it is."},"done_when":{"type":"string","minLength":1,"maxLength":4000,"description":"How to tell the task is done."}},"required":["id","wave","title","brief","files","complexity","done_when"],"additionalProperties":false},"description":"The tasks, each in a wave."},"change_tasks":{"type":"array","maxItems":40,"items":{"type":"object","properties":{"id":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,31}$","description":"Id of a task in the plan."},"wave":{"type":"integer","minimum":1,"maximum":8,"description":"Wave the task runs in; a wave starts when the one before it is verified."},"title":{"type":"string","minLength":1,"maxLength":200,"description":"Short title of the task."},"brief":{"type":"string","minLength":1,"maxLength":8000,"description":"What the task changes and how, for whoever does it."},"files":{"type":"array","maxItems":100,"items":{"type":"string","minLength":1,"maxLength":300},"description":"Files the task changes."},"shared_files":{"type":"array","maxItems":100,"items":{"type":"string","minLength":1,"maxLength":300},"description":"Files other tasks of the same wave also change."},"complexity":{"type":"string","enum":["low","medium","high"],"description":"How hard it is."},"done_when":{"type":"string","minLength":1,"maxLength":4000,"description":"How to tell the task is done."}},"required":["id"],"additionalProperties":false}},"remove_tasks":{"type":"array","minItems":1,"maxItems":40,"items":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,31}$","description":"Id of a task in the plan."},"description":"Tasks to remove."},"reopen_tasks":{"type":"array","minItems":1,"maxItems":40,"items":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,31}$","description":"Id of a task in the plan."},"description":"Done tasks to open again."}},"required":["plan"],"additionalProperties":false}},"task":{"description":"Start tasks when you begin them, or mark them blocked with the reason. Returns their new status.","destination":"internal:plan","input_schema":{"type":"object","properties":{"plan":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the plan."},"op":{"type":"string","enum":["start","block"],"description":"start or block."},"ids":{"type":"array","minItems":1,"maxItems":40,"items":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,31}$","description":"Id of a task in the plan."},"description":"The tasks."},"reason":{"type":"string","minLength":1,"maxLength":4000,"description":"Why the tasks are blocked."},"branch":{"type":"string","minLength":1,"maxLength":200,"description":"Branch the tasks are done on."}},"required":["plan","op","ids"],"additionalProperties":false}},"verify":{"description":"Record the checks you ran on a commit for one wave or the whole plan. Returns whether the wave or plan passed and what comes next.","destination":"internal:plan","input_schema":{"type":"object","properties":{"plan":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the plan."},"scope":{"type":"string","enum":["wave","plan"],"description":"One wave or the whole plan."},"wave":{"type":"integer","minimum":1,"description":"The wave, for scope wave."},"commit":{"type":"string","pattern":"^[0-9a-f]{40}$","description":"Full commit sha."},"checks":{"type":"array","minItems":1,"maxItems":50,"items":{"type":"object","properties":{"command":{"type":"string","minLength":1,"maxLength":1000,"description":"The command that ran."},"exit_code":{"type":"integer","description":"Its exit code."},"summary":{"type":"string","minLength":1,"maxLength":4000,"description":"What the output said."}},"required":["command","exit_code"],"additionalProperties":false}}},"required":["plan","scope","commit","checks"],"additionalProperties":false}},"review":{"description":"Ask for an independent review of a commit once the plan is verified. Returns the review to wait for.","destination":"internal:plan","input_schema":{"type":"object","properties":{"plan":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the plan."},"commit":{"type":"string","pattern":"^[0-9a-f]{40}$","description":"Full commit sha."},"context":{"type":"string","minLength":1,"maxLength":2000,"description":"What the reviewer should know."}},"required":["plan","commit"],"additionalProperties":false}},"record_review":{"description":"As the reviewer, record your verdict, a summary and the findings. Returns what was recorded.","destination":"internal:plan","input_schema":{"type":"object","properties":{"verdict":{"type":"string","enum":["pass","changes_requested"],"description":"pass or changes_requested."},"summary":{"type":"string","minLength":1,"maxLength":4000,"description":"What you reviewed and what you found."},"findings":{"type":"array","maxItems":200,"items":{"type":"object","properties":{"severity":{"type":"string","enum":["blocking","major","minor"]},"file":{"type":"string","minLength":1,"maxLength":300,"description":"File the finding is in."},"line":{"type":"integer","minimum":1,"description":"Line the finding is on."},"text":{"type":"string","minLength":1,"maxLength":4000,"description":"What is wrong and how it fails."}},"required":["severity","text"],"additionalProperties":false}}},"required":["verdict","summary","findings"],"additionalProperties":false}},"finding":{"description":"Resolve review findings with the reason, or turn them into a task that fixes them. Returns the open findings left.","destination":"internal:plan","input_schema":{"type":"object","properties":{"plan":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the plan."},"op":{"type":"string","enum":["resolve","fix_task"],"description":"resolve or fix_task."},"ids":{"type":"array","minItems":1,"maxItems":40,"items":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$"},"description":"Ids of the findings."},"reason":{"type":"string","minLength":1,"maxLength":4000,"description":"Why the findings are resolved."},"task":{"type":"object","properties":{"id":{"type":"string","pattern":"^[a-z0-9][a-z0-9-]{0,31}$","description":"Id of a task in the plan."},"wave":{"type":"integer","minimum":1,"maximum":8,"description":"Wave the task runs in; a wave starts when the one before it is verified."},"title":{"type":"string","minLength":1,"maxLength":200,"description":"Short title of the task."},"brief":{"type":"string","minLength":1,"maxLength":8000,"description":"What the task changes and how, for whoever does it."},"files":{"type":"array","maxItems":100,"items":{"type":"string","minLength":1,"maxLength":300},"description":"Files the task changes."},"shared_files":{"type":"array","maxItems":100,"items":{"type":"string","minLength":1,"maxLength":300},"description":"Files other tasks of the same wave also change."},"complexity":{"type":"string","enum":["low","medium","high"],"description":"How hard it is."},"done_when":{"type":"string","minLength":1,"maxLength":4000,"description":"How to tell the task is done."}},"required":["id","wave","title","brief","files","complexity","done_when"],"additionalProperties":false}},"required":["plan","op","ids"],"additionalProperties":false}},"map":{"description":"Read or write the map of a repository: where things are and how to build and test it. Name the plan or the repo, never both.","destination":"internal:plan","input_schema":{"type":"object","properties":{"plan":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the plan."},"repo":{"type":"string","minLength":1,"maxLength":500,"description":"The repository: a remote URL or a ~/ path on your computer."},"op":{"type":"string","enum":["read","write"],"description":"read or write."},"map":{"type":"string","minLength":1,"maxLength":65536,"description":"The whole map, for write."}},"required":["op"],"additionalProperties":false}},"checks":{"description":"Propose the checks a plan runs, each with its tier and the paths that trigger it. Returns the checks the plan now holds.","destination":"internal:plan","input_schema":{"type":"object","properties":{"plan":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the plan."},"checks":{"type":"array","minItems":1,"items":{"type":"object","properties":{"tier":{"type":"string","enum":["setup","fast","slow"],"description":"When the check runs."},"command":{"type":"string","minLength":1,"maxLength":1000,"description":"The command to run."},"paths":{"type":"array","maxItems":100,"items":{"type":"string","minLength":1,"maxLength":300},"description":"Paths whose change makes the check run; none means always."}},"required":["tier","command"],"additionalProperties":false}}},"required":["plan","checks"],"additionalProperties":false}},"ship":{"description":"Mark a verified plan shipped, with the pull request or the pushed commit. Returns the shipped plan.","destination":"internal:plan","input_schema":{"type":"object","properties":{"plan":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the plan."},"result":{"type":"object","properties":{"pr_url":{"type":"string","pattern":"^https://[^\\s\"<>]+$","maxLength":500,"description":"https URL of the pull request."},"pr_number":{"type":"integer","minimum":1,"description":"Number of the pull request."},"pushed_sha":{"type":"string","pattern":"^[0-9a-f]{40}$","description":"Full commit sha."}},"additionalProperties":false}},"required":["plan"],"additionalProperties":false}},"state":{"description":"Pause, resume, abandon or reopen a plan, or mark that it needs the user with your question. Returns the new status.","destination":"internal:plan","input_schema":{"type":"object","properties":{"plan":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the plan."},"to":{"type":"string","enum":["pause","resume","abandon","reopen","needs_user"],"description":"The new state."},"reason":{"type":"string","minLength":1,"maxLength":4000,"description":"Why."},"question":{"type":"string","minLength":1,"maxLength":4000,"description":"What you need the user to answer, for needs_user."}},"required":["plan","to"],"additionalProperties":false}},"note":{"description":"Write a note on a plan for whoever works on it next. Returns the note count.","destination":"internal:plan","input_schema":{"type":"object","properties":{"plan":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the plan."},"text":{"type":"string","minLength":1,"maxLength":4000,"description":"The note."}},"required":["plan","text"],"additionalProperties":false}},"decision":{"description":"Record a decision you made on a plan and why. Returns the decision count.","destination":"internal:plan","input_schema":{"type":"object","properties":{"plan":{"type":"string","pattern":"^[0-7][0-9A-HJKMNP-TV-Z]{25}$","description":"Id of the plan."},"kind":{"type":"string","enum":["scope","design","dependency","test","risk","other"],"description":"What the decision is about."},"text":{"type":"string","minLength":1,"maxLength":4000,"description":"The decision and why."}},"required":["plan","kind","text"],"additionalProperties":false}}}}$json$::jsonb,
    '{"create":"write-reversible","show":"read","update":"write-reversible","task":"write-reversible","verify":"write-reversible","review":"write-reversible","record_review":"write-reversible","finding":"write-reversible","map":"write-reversible","checks":"write-reversible","ship":"write-reversible","state":"write-reversible","note":"write-reversible","decision":"write-reversible"}'::jsonb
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

-- 2. user_tool_defaults CHECK, as 0088 section 3.
ALTER TABLE runtime.user_tool_defaults DROP CONSTRAINT IF EXISTS user_tool_defaults_tool_id_check;
ALTER TABLE runtime.user_tool_defaults ADD CONSTRAINT user_tool_defaults_tool_id_check
  CHECK (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan'));

-- Grant policies, as 0112 (insert) and 0088 (delete) with 'plan' in the first-party list. ALTER
-- POLICY keeps the names and RESTRICTIVE kind.
ALTER POLICY registry_first_party_insert ON policy."grant"
  WITH CHECK (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan')
    OR policy.registry_tool_visible(tool_id, user_id))
    AND mode = 'allow' AND limits IS NULL);

ALTER POLICY registry_first_party_delete ON policy."grant"
  USING (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan')
    OR policy.registry_tool_visible(tool_id, user_id)));

-- Default-rule policies and purge, as 0101 with 'plan' in the first-party list.
ALTER POLICY registry_default_rule_insert ON policy.policy_rule
  WITH CHECK (scope = 'agent' AND scope_ref IS NOT NULL
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND ((mode = 'ask' AND always_ask AND conditions IN (
        '{"tool_ref":"files@*:delete"}'::jsonb, '{"tool_ref":"routines@*:delete"}'::jsonb,
        '{"tool_ref":"computer@*:start_program"}'::jsonb))
      OR (((mode = 'ask' AND always_ask) OR mode = 'deny')
        AND policy.registry_rule_tool_id(conditions)
          NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan')
        AND policy.registry_tool_visible(policy.registry_rule_tool_id(conditions), user_id))));

ALTER POLICY registry_default_rule_delete ON policy.policy_rule
  USING (scope = 'agent' AND scope_ref IS NOT NULL
    AND created_from_approval_id IS NULL AND expires_at IS NULL
    AND ((mode = 'ask' AND always_ask AND conditions IN (
        '{"tool_ref":"files@*:delete"}'::jsonb, '{"tool_ref":"routines@*:delete"}'::jsonb,
        '{"tool_ref":"computer@*:start_program"}'::jsonb))
      OR (((mode = 'ask' AND always_ask) OR mode = 'deny')
        AND policy.registry_rule_tool_id(conditions)
          NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan')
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
            NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan')));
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
