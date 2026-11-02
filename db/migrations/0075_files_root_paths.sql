-- Owning component: operational-store (schema tools; in-place update of one seeded row, idempotent).
-- `files` read and list accept a path starting with '/', which reaches the user's shared root
-- (for example '/report.pdf'); paths without '/' stay in the agent's own folder. write and delete
-- stay own-folder only and reject '/'. The tool and action descriptions tell the model this. The
-- row then equals the `files` entry of FIRST_PARTY_TOOL_SEEDS in
-- packages/api-contract/src/first-party-tools.ts. As 0073 does for `computer`, the immutability
-- trigger is lifted only for this update and restored in the same transaction (one transaction per
-- migration file). Risk classes are unchanged. As in 0066 and 0073, the migrator is subject to
-- FORCE ROW LEVEL SECURITY, so FORCE is lifted for the update, with the system user id set, and
-- restored below.
ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '00000000000000000000000000', true);

DO $$
DECLARE
  new_description constant text := $desc$Read and list files in the agent's own folder or, for paths starting with '/', the user's shared root (e.g. '/report.pdf'). Write and delete only work in the agent's own folder.$desc$;
  new_schema constant jsonb := $json${"allowed_domains":["internal:files"],"actions":{"read":{"description":"Read a text file from the user's shared root (path starting with '/', e.g. '/report.pdf') or the agent's own folder (any other path).","destination":"internal:files","input_schema":{"type":"object","properties":{"path":{"type":"string","description":"Starts with '/' for the user's shared root, e.g. '/report.pdf'. Otherwise relative to the agent's folder."},"offset":{"type":"integer","minimum":0,"description":"First character to return. Default 0."},"max_chars":{"type":"integer","minimum":1,"maximum":8000,"description":"Most characters to return. Default 8000."}},"required":["path"],"additionalProperties":false}},"list":{"description":"List files in the user's shared root (prefix starting with '/', e.g. '/' for all of it) or the agent's own folder (any other prefix), 100 per page.","destination":"internal:files","input_schema":{"type":"object","properties":{"prefix":{"type":"string","description":"Only list paths starting with this prefix. '/' alone lists the whole shared root."},"cursor":{"type":"string","description":"Path after which the page starts."}},"additionalProperties":false}},"write":{"description":"Create or replace a text file in the agent's own folder. Paths starting with '/' are rejected.","destination":"internal:files","input_schema":{"type":"object","properties":{"path":{"type":"string","description":"Path relative to the agent's folder. Must not start with '/'."},"content":{"type":"string","description":"New UTF-8 text content."},"expected_version":{"type":"integer","minimum":0,"description":"Version the file must currently have; 0 means it must not exist."}},"required":["path","content"],"additionalProperties":false}},"delete":{"description":"Delete a file from the agent's own folder. Paths starting with '/' are rejected.","destination":"internal:files","input_schema":{"type":"object","properties":{"path":{"type":"string","description":"Path relative to the agent's folder. Must not start with '/'."},"expected_version":{"type":"integer","minimum":0,"description":"Version the file must currently have."}},"required":["path"],"additionalProperties":false}}}}$json$::jsonb;
BEGIN
  IF EXISTS (
    SELECT 1 FROM tools.tool_version v
    WHERE v.tool_id = 'files' AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM new_schema OR v.description IS DISTINCT FROM new_description)
  ) THEN
    ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable;
    UPDATE tools.tool_version v
    SET schema = new_schema, description = new_description
    WHERE v.tool_id = 'files' AND v.version = 1 AND v.user_id IS NULL
      AND (v.schema IS DISTINCT FROM new_schema OR v.description IS DISTINCT FROM new_description);
    ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable;
  END IF;
END
$$;

ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '', true);
