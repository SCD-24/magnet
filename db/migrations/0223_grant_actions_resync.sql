SET LOCAL lock_timeout = '5s';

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
               CROSS JOIN LATERAL (
                      SELECT x #>> '{}' AS action
                        FROM jsonb_array_elements(
                               CASE WHEN jsonb_typeof(e -> 'actions') = 'array' THEN e -> 'actions'
                                    ELSE '[]'::jsonb END) AS x
                       WHERE jsonb_typeof(x) = 'string') AS act
              WHERE e ->> 'tool_id' = g2.tool_id
           ), ARRAY[]::text[]) AS actions
      FROM policy."grant" g2
      JOIN registry.agent a ON a.id = g2.agent_id AND a.owner_id = g2.user_id
      JOIN registry.agent_definition d
        ON d.agent_id = a.id AND d.version = a.active_definition_version
     WHERE g2.tool_id IS NOT NULL
       AND EXISTS (
         SELECT 1
           FROM jsonb_array_elements(
                  CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
                       ELSE '[]'::jsonb END) AS m
          WHERE m ->> 'tool_id' = g2.tool_id)
  ) b
 WHERE g.ctid = b.row_id
   AND (g.actions IS NULL OR NOT (g.actions @> b.actions AND g.actions <@ b.actions));

ALTER TABLE policy."grant" FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent FORCE ROW LEVEL SECURITY;
