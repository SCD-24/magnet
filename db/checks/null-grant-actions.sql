SELECT tool_id, count(*) AS grants
  FROM policy."grant"
 WHERE actions IS NULL AND mode <> 'deny'
 GROUP BY tool_id
 ORDER BY tool_id;
