-- Stored agent specs whose user-tool or MCP-tool entry names an action, version or tool that does
-- not exist (#861, the non-first-party half of #841).
--
-- Read-only. Must return no rows. Run it with stored-first-party-actions.sql, as a role that
-- bypasses row-level security (the tables are FORCE ROW LEVEL SECURITY, so any other role sees
-- only the rows of its own app.user_id, and every other user's tool shows as unknown_tool):
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f db/checks/stored-tool-actions.sql
--
-- FIRST_PARTY_ACTION_RENAMES does not apply here, by decision: the actions of a user or MCP tool
-- never change under a stored spec. Its versions are insert-only rows owned by the user (only
-- status, lint_status and redteam_status may change, tools.tool_version_immutable), so a stored
-- tool_id@version names the same actions for good, and a new version is a new entry the user
-- picks. Tool ids cannot meet a first-party id (a user tool id is a ULID, an MCP tool id is
-- mcp_<server ULID>_<name>), and an action name is scoped by its tool id in the grant and in the
-- tool_ref, so a user action that shares a name with a first-party action is not a collision.
-- What can still go wrong is listed here, every definition version, not only the active one:
--   unknown_tool    no tools.tool row (another user's under row-level security, or a hand-written or
--                   legacy entry: a tool with a version cannot be deleted)
--   foreign_tool    the tool belongs to another user than the agent's owner (only seen with RLS bypassed)
--   unknown_version no tools.tool_version row for the stored version (or it is not an integer)
--   unknown_action  the stored version's risk_classes has no such action
-- Version status (revoked, pending approval) is out of scope; a JSON null action is ignored.
-- A row is not a leak: the registry grants only visible tools, and the Guard and the catalogue
-- refuse a ref whose version or action does not exist, so it fails closed.
-- First-party tools (tools.tool rows with owner_id IS NULL and kind 'builtin') are left to
-- stored-first-party-actions.sql.
SELECT d.agent_id,
       d.version,
       d.version = a.active_definition_version AS active,
       e.tool_id,
       e.tool_version,
       e.action,
       CASE WHEN t.id IS NULL THEN 'unknown_tool'
            WHEN t.owner_id IS NOT NULL AND t.owner_id <> a.owner_id THEN 'foreign_tool'
            WHEN v.tool_id IS NULL THEN 'unknown_version'
            ELSE 'unknown_action' END AS problem
  FROM registry.agent_definition d
  JOIN registry.agent a ON a.id = d.agent_id
 CROSS JOIN LATERAL jsonb_array_elements(
         CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
              ELSE '[]'::jsonb END) AS s
 CROSS JOIN LATERAL (
         SELECT s ->> 'tool_id' AS tool_id, s ->> 'version' AS tool_version, act AS action
           FROM jsonb_array_elements_text(
                  CASE WHEN jsonb_typeof(s -> 'actions') = 'array' THEN s -> 'actions'
                       ELSE '[]'::jsonb END) AS act) AS e
  LEFT JOIN tools.tool t ON t.id = e.tool_id
  LEFT JOIN tools.tool_version v
    ON v.tool_id = e.tool_id
   AND e.tool_version ~ '^[0-9]{1,9}$' AND v.version = e.tool_version::int
 WHERE e.tool_id IS NOT NULL
   AND e.action IS NOT NULL
   AND (t.id IS NULL OR NOT (t.owner_id IS NULL AND t.kind IS NOT DISTINCT FROM 'builtin'))
   AND (t.id IS NULL
        OR (t.owner_id IS NOT NULL AND t.owner_id <> a.owner_id)
        OR v.tool_id IS NULL
        OR NOT (v.risk_classes ? e.action))
 ORDER BY active DESC, d.agent_id, d.version, e.tool_id, e.action;
