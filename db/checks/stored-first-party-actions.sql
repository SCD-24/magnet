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
