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
