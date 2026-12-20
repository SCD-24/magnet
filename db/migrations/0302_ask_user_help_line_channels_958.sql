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
