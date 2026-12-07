-- Owning component: operational-store (schema tools; in-place update of one seeded description, idempotent).
-- Issue #958, the #958 follow-up design spec, section 1. The `ask_user` description (0297) is the
-- help line the tools pages show under the "Ask the user" switch. It now also says where a question
-- shows: the Overview > Questions switch of #1338 already says so, and one text on both pages
-- avoids two versions. A user who sets the tool on for new agents and then uses one in Slack
-- would otherwise wait for a card that never comes.
-- As 0289: the row then equals the `ask_user` entry of FIRST_PARTY_TOOL_SEEDS in
-- packages/api-contract/src/first-party-tools.ts. Only tools.tool_version.description is
-- written: the schema (0293) and the risk classes are unchanged, so no agent definition or grant
-- moves, and no agent that did not opt in changes. FORCE is lifted for the update, with the
-- system user id set, and the immutability trigger only for the update; both are restored below
-- (one transaction per migration file).
ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '00000000000000000000000000', true);

DO $$
DECLARE
  new_description constant text := $desc$Lets this agent pause a task and ask you a question with options. It waits until you answer or the question expires. Questions show in the app. In Slack, Teams, email and text the agent asks in its reply instead.$desc$;
BEGIN
  IF EXISTS (
    SELECT 1 FROM tools.tool_version v
    WHERE v.tool_id = 'ask_user' AND v.version = 1 AND v.user_id IS NULL
      AND v.description IS DISTINCT FROM new_description
  ) THEN
    ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable;
    UPDATE tools.tool_version v
    SET description = new_description
    WHERE v.tool_id = 'ask_user' AND v.version = 1 AND v.user_id IS NULL
      AND v.description IS DISTINCT FROM new_description;
    ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable;
  END IF;
END
$$;

ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '', true);
