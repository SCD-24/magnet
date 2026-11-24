-- Stored agent specs that name a first-party action the tool does not have (#841).
--
-- Read-only. Must return no rows. Run it before a deploy that renames or removes a seed action,
-- and after one that adds the first entry to FIRST_PARTY_ACTION_RENAMES, as a role that bypasses
-- row-level security (the tables are FORCE ROW LEVEL SECURITY, so any other role sees only the
-- rows of its own app.user_id and an empty result proves nothing):
--
--   psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -f db/checks/stored-first-party-actions.sql
--
-- Every definition version is checked, not only the active one: a rollback can activate any of
-- them, and the sync refuses a version with an unknown action (`first_party_action_mismatch`).
-- A row is not a leak: an unknown name fails closed, as a refused deploy. A name that
-- FIRST_PARTY_ACTION_RENAMES maps is still listed, because the stored spec keeps the old name.
-- Only first-party tools are covered (tools.tool_version rows with user_id IS NULL, version 1).
-- MCP and user tools take their action names from user tool versions: stored-tool-actions.sql
-- checks them (#861).
SELECT d.agent_id,
       d.version,
       d.version = a.active_definition_version AS active,
       t ->> 'tool_id' AS tool_id,
       act AS unknown_action
  FROM registry.agent_definition d
  JOIN registry.agent a ON a.id = d.agent_id
 CROSS JOIN LATERAL jsonb_array_elements(
         CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
              ELSE '[]'::jsonb END) AS t
 CROSS JOIN LATERAL jsonb_array_elements_text(
         CASE WHEN jsonb_typeof(t -> 'actions') = 'array' THEN t -> 'actions'
              ELSE '[]'::jsonb END) AS act
  JOIN tools.tool_version v
    ON v.tool_id = t ->> 'tool_id' AND v.version = 1 AND v.user_id IS NULL
 WHERE NOT (v.risk_classes ? act)
 ORDER BY active DESC, d.agent_id, d.version, tool_id, unknown_action;
