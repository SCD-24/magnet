ALTER TABLE tools.tool_version NO FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '00000000000000000000000000', true);

DO $$
DECLARE
  files_description constant text := $desc$Read and list files in the agent's own folder or, for paths starting with '/', the user's shared root (e.g. '/report.pdf'). View opens a file the user attached to a message. Write, edit and delete also accept a leading '/' for the shared root. A path starting with '~/' is a file in your computer's home folder (for example a repository checkout); view does not take '~/' paths. For repository work (builds, tests, git, many files) use the computer tool's exec action; files is for single files.$desc$;
  rooms_description constant text := $desc$List the rooms you belong to, read their recent messages and post to them on demand. Limited to rooms you are a member of. Nothing is loaded automatically. Offered on one-to-one chat turns only: a turn in a room does not have this tool.$desc$;
BEGIN
  IF EXISTS (
    SELECT 1 FROM tools.tool_version v
    WHERE v.version = 1 AND v.user_id IS NULL
      AND ((v.tool_id = 'files' AND v.description IS DISTINCT FROM files_description)
        OR (v.tool_id = 'rooms' AND v.description IS DISTINCT FROM rooms_description))
  ) THEN
    ALTER TABLE tools.tool_version DISABLE TRIGGER tool_version_immutable;
    UPDATE tools.tool_version v
    SET description = CASE v.tool_id WHEN 'files' THEN files_description ELSE rooms_description END
    WHERE v.version = 1 AND v.user_id IS NULL
      AND ((v.tool_id = 'files' AND v.description IS DISTINCT FROM files_description)
        OR (v.tool_id = 'rooms' AND v.description IS DISTINCT FROM rooms_description));
    ALTER TABLE tools.tool_version ENABLE TRIGGER tool_version_immutable;
  END IF;
END
$$;

ALTER TABLE tools.tool_version FORCE ROW LEVEL SECURITY;
SELECT set_config('app.user_id', '', true);
