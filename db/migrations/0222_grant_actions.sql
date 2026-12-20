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
