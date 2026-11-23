-- Owning component: operational-store (schema policy; backfill reads schema registry; idempotent)
-- Refs #804, slice 1a (data plumbing only; the Policy Guard does not read the column yet).
-- The Policy Guard matches a grant by tool only, so a grant of `gh` covers every action of it.
-- The per-action allowlist lives only in registry.agent_definition.spec.tools[].actions. This adds
-- the allowlist to the grant row so the guard can check the action (slice 1b):
-- 1. policy."grant".actions text[]. NULL means "every action" (legacy) and exists only for the
--    length of the rollout: a row written by a registry pod of the previous release stays NULL
--    until the next sync. An empty array means no action. A later slice makes NULL deny.
-- 2. Backfill: for every grant with a tool_id, the union of the actions of the entries
--    naming that tool in the agent's ACTIVE definition (an entry without an actions array counts
--    as no actions, as in the registry's mergeEntries). A grant with no matching entry (a tool
--    that is no longer on the allowlist, an agent without an active definition, the NULL tool_id
--    wildcard) stays NULL, i.e. all actions; slice 1b must decide about those.
-- 3. registry_service: may UPDATE only the actions column (to keep it equal to the allowlist when
--    a definition changes without touching mode or limits), under RESTRICTIVE policies of the
--    same shape as the insert/delete ones, and the insert check bounds the list (no NULL
--    element, at most 100). INSERT already covers the new column through the table-level
--    privilege of 0056; the policy keeps the shape of 0188 otherwise.
-- As in 0064, FORCE RLS is lifted only for the backfill (the migrator has no app.user_id) on the
-- two tables read or written and restored in this same transaction.
SET LOCAL lock_timeout = '5s';

ALTER TABLE policy."grant" ADD COLUMN IF NOT EXISTS actions text[];

GRANT UPDATE (actions) ON policy."grant" TO registry_service;

ALTER POLICY registry_first_party_insert ON policy."grant"
  WITH CHECK (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory')
    OR policy.registry_tool_visible(tool_id, user_id))
    AND mode = 'allow' AND limits IS NULL
    AND (actions IS NULL OR (cardinality(actions) <= 100 AND array_position(actions, NULL) IS NULL)));

DROP POLICY IF EXISTS registry_first_party_update ON policy."grant";
CREATE POLICY registry_first_party_update ON policy."grant" AS RESTRICTIVE FOR UPDATE
  TO registry_service
  USING (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory')
    OR policy.registry_tool_visible(tool_id, user_id)))
  WITH CHECK (tool_id IS NOT NULL AND (tool_id IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory')
    OR policy.registry_tool_visible(tool_id, user_id))
    AND actions IS NOT NULL AND cardinality(actions) <= 100 AND array_position(actions, NULL) IS NULL);

ALTER TABLE registry.agent NO FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition NO FORCE ROW LEVEL SECURITY;
ALTER TABLE policy."grant" NO FORCE ROW LEVEL SECURITY;

UPDATE policy."grant" g
   SET actions = b.actions
  FROM (
    SELECT g2.ctid AS row_id,
           COALESCE((
             SELECT array_agg(DISTINCT act.action)
               FROM jsonb_array_elements(
                      CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
                           ELSE '[]'::jsonb END) AS e
               CROSS JOIN LATERAL jsonb_array_elements_text(
                      CASE WHEN jsonb_typeof(e -> 'actions') = 'array' THEN e -> 'actions'
                           ELSE '[]'::jsonb END) AS act(action)
              WHERE e ->> 'tool_id' = g2.tool_id
           ), ARRAY[]::text[]) AS actions
      FROM policy."grant" g2
      JOIN registry.agent a ON a.id = g2.agent_id AND a.owner_id = g2.user_id
      JOIN registry.agent_definition d
        ON d.agent_id = a.id AND d.version = a.active_definition_version
     WHERE g2.tool_id IS NOT NULL AND g2.actions IS NULL
       AND EXISTS (
         SELECT 1
           FROM jsonb_array_elements(
                  CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
                       ELSE '[]'::jsonb END) AS m
          WHERE m ->> 'tool_id' = g2.tool_id)
  ) b
 WHERE g.ctid = b.row_id;

ALTER TABLE policy."grant" FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent FORCE ROW LEVEL SECURITY;
