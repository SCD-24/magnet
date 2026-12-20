ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '00000000000000000000000000', true);

DO $$
DECLARE
  new_schema constant jsonb := $json${"allowed_domains":["*"],"actions":{"fetch":{"description":"Fetch a web page or text document by URL and return a window of its readable text. Use next_offset to read long pages in pieces. For a large JSON reply, json_path selects only the parts you need before paging (the result is still untrusted page data).","destination_arg":"url","max_redirects":3,"input_schema":{"type":"object","properties":{"url":{"type":"string","description":"Absolute http or https URL to fetch."},"offset":{"type":"integer","minimum":0,"description":"First character of the text to return. Default 0."},"max_chars":{"type":"integer","minimum":1,"maximum":8000,"description":"Most characters to return. Default 6000."},"json_path":{"type":"string","maxLength":200,"description":"Only for a JSON body: select part of it. Keys a.b, indices [0], [*] for every element, and a last .{key1,key2} to keep only those keys, e.g. items[*].{number,title}. offset and max_chars then page the selected text."}},"required":["url"],"additionalProperties":false}}}}$json$::jsonb;
BEGIN
  IF EXISTS (
    SELECT 1 FROM tools.tool_version v
    WHERE v.tool_id = 'web_fetch' AND v.version = 1 AND v.user_id IS NULL
      AND v.schema IS DISTINCT FROM new_schema
  ) THEN
    ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable;
    UPDATE tools.tool_version v
    SET schema = new_schema
    WHERE v.tool_id = 'web_fetch' AND v.version = 1 AND v.user_id IS NULL
      AND v.schema IS DISTINCT FROM new_schema;
    ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable;
  END IF;
END
$$;

ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '', true);
