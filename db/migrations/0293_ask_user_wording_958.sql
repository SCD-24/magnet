ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '00000000000000000000000000', true);

DO $$
DECLARE
  new_schema constant jsonb := $json${"allowed_domains":["internal:ask_user"],"actions":{"ask":{"description":"Ask the user one question with options to choose from. Use it only when you cannot go on without the user and a wrong guess would cost them work or cannot be undone. Do not ask what you can find out yourself or what the user already said. Give 2 to 6 short options (a few words each, no numbering), one question per call, and never put secrets in it. The task pauses until the user answers or the question expires; the answer comes back as the tool result.","destination":"internal:ask_user","input_schema":{"type":"object","properties":{"question":{"type":"string","minLength":1,"maxLength":2000,"description":"The question, in plain words."},"options":{"type":"array","minItems":1,"maxItems":20,"items":{"type":"object","properties":{"id":{"type":"string","minLength":1,"maxLength":64,"description":"Short id of the option, unique in this question."},"label":{"type":"string","minLength":1,"maxLength":200,"description":"What the user sees on the option."},"description":{"type":"string","maxLength":500,"description":"Optional line that explains the option."}},"required":["id","label"],"additionalProperties":false},"description":"The choices: give 2 to 6 short options, each with its own id."},"multiple":{"type":"boolean","description":"Set true to let the user choose more than one option. Default false."},"ttl_minutes":{"type":"integer","minimum":1,"maximum":10080,"description":"Minutes until the question expires, 1 to 10080. Default 1440."}},"required":["question","options"],"additionalProperties":false}}}}$json$::jsonb;
BEGIN
  IF EXISTS (
    SELECT 1 FROM tools.tool_version v
    WHERE v.tool_id = 'ask_user' AND v.version = 1 AND v.user_id IS NULL
      AND v.schema IS DISTINCT FROM new_schema
  ) THEN
    ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable;
    UPDATE tools.tool_version v
    SET schema = new_schema
    WHERE v.tool_id = 'ask_user' AND v.version = 1 AND v.user_id IS NULL
      AND v.schema IS DISTINCT FROM new_schema;
    ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable;
  END IF;
END
$$;

ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '', true);
