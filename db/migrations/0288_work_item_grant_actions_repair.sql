SET LOCAL lock_timeout = '5s';

ALTER TABLE registry.agent NO FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition NO FORCE ROW LEVEL SECURITY;
ALTER TABLE policy."grant" NO FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  v_all constant text[] :=
    ARRAY['create', 'fact', 'handoff', 'list', 'show', 'state', 'update'];
  v_fixed bigint;
BEGIN
  WITH spec_actions AS (
    SELECT a.id AS agent_id, a.owner_id,
           COALESCE((
             SELECT array_agg(u.action ORDER BY u.first_seen)
               FROM (SELECT x.action, min(x.seen) AS first_seen
                       FROM (SELECT t.v #>> '{}' AS action,
                                    e.ord * 1000 + t.ord AS seen
                               FROM jsonb_array_elements(
                                      CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array'
                                           THEN d.spec -> 'tools' ELSE '[]'::jsonb END)
                                    WITH ORDINALITY AS e(entry, ord)
                              CROSS JOIN LATERAL jsonb_array_elements(
                                      CASE WHEN jsonb_typeof(e.entry -> 'actions') = 'array'
                                           THEN e.entry -> 'actions' ELSE '[]'::jsonb END)
                                    WITH ORDINALITY AS t(v, ord)
                              WHERE e.entry ->> 'tool_id' = 'work_item'
                                AND jsonb_typeof(t.v) = 'string') AS x
                      GROUP BY x.action) AS u),
                    ARRAY[]::text[]) AS wanted
      FROM registry.agent a
      JOIN registry.agent_definition d
        ON d.agent_id = a.id AND d.version = a.active_definition_version
     WHERE jsonb_typeof(d.spec) = 'object'
       AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(
           CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
                ELSE '[]'::jsonb END) AS e
          WHERE e ->> 'tool_id' = 'work_item')
  )
  UPDATE policy."grant" g
     SET actions = s.wanted[1:100]
    FROM spec_actions s
   WHERE g.agent_id = s.agent_id AND g.user_id = s.owner_id
     AND g.tool_id = 'work_item'
     AND g.actions IS NOT NULL
     AND (SELECT array_agg(x ORDER BY x) FROM unnest(g.actions) AS x) = v_all
     AND (SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::text[])
            FROM unnest(s.wanted[1:100]) AS x) <> v_all;
  GET DIAGNOSTICS v_fixed = ROW_COUNT;
  RAISE NOTICE '0288: work_item grant actions narrowed to the spec on % grants', v_fixed;
END
$$;

ALTER TABLE policy."grant" FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent FORCE ROW LEVEL SECURITY;
