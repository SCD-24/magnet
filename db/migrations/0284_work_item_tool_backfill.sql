SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION pg_temp.backfill_ulid() RETURNS text
LANGUAGE plpgsql VOLATILE
AS $$
DECLARE
  alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  ms bigint := floor(extract(epoch FROM clock_timestamp()) * 1000);
  v_id text := '';
BEGIN
  FOR i IN 1..10 LOOP
    v_id := substr(alphabet, (ms % 32)::int + 1, 1) || v_id;
    ms := ms / 32;
  END LOOP;
  FOR i IN 1..16 LOOP
    v_id := v_id || substr(alphabet, floor(random() * 32)::int + 1, 1);
  END LOOP;
  RETURN v_id;
END
$$;

ALTER TABLE registry.agent NO FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition NO FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.deployment NO FORCE ROW LEVEL SECURITY;
ALTER TABLE policy."grant" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE runtime.user_tool_defaults NO FORCE ROW LEVEL SECURITY;

DROP TABLE IF EXISTS pg_temp.work_item_backfill;
CREATE TEMP TABLE work_item_backfill AS
SELECT a.id AS agent_id, a.owner_id, a.active_definition_version AS old_version,
       (SELECT max(m.version) FROM registry.agent_definition m WHERE m.agent_id = a.id) + 1
         AS new_version,
       d.spec || jsonb_build_object('tools',
         CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
              ELSE '[]'::jsonb END
         || jsonb_build_array(jsonb_build_object(
              'tool_id', 'work_item', 'version', 1,
              'actions', jsonb_build_array(
                'create', 'show', 'list', 'fact', 'state', 'handoff', 'update'))))
         AS new_spec
  FROM registry.agent a
  JOIN registry.agent_definition d
    ON d.agent_id = a.id AND d.version = a.active_definition_version
 WHERE jsonb_typeof(d.spec) = 'object'
   AND NOT EXISTS (
     SELECT 1 FROM jsonb_array_elements(
       CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
            ELSE '[]'::jsonb END) AS e
      WHERE e ->> 'tool_id' = 'work_item')
   AND NOT EXISTS (
     SELECT 1 FROM runtime.user_tool_defaults u
      WHERE u.user_id = a.owner_id AND u.tool_id = 'work_item'
        AND u.include_in_new_agents = false);

INSERT INTO registry.agent_definition (agent_id, version, spec, created_at, created_by, risky)
SELECT b.agent_id, b.new_version, b.new_spec, now(), 'migration:0284_work_item_tool_backfill', true
  FROM pg_temp.work_item_backfill b;

INSERT INTO registry.deployment
  (id, agent_id, owner_id, version, kind, previous_version, eval_status, deployed_by)
SELECT pg_temp.backfill_ulid(), b.agent_id, b.owner_id, b.new_version, 'deploy', b.old_version,
       'acknowledged_unevaluated', 'migration:0284_work_item_tool_backfill'
  FROM pg_temp.work_item_backfill b;

UPDATE registry.agent a SET active_definition_version = b.new_version
  FROM pg_temp.work_item_backfill b
 WHERE a.id = b.agent_id;

DO $$
DECLARE
  v_agents bigint;
  v_grants bigint;
BEGIN
  SELECT count(*) INTO v_agents FROM pg_temp.work_item_backfill;
  INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id, actions)
  SELECT a.id, 'work_item', 'allow', a.owner_id,
         CASE WHEN jsonb_typeof(w.entry -> 'actions') = 'array' THEN
                COALESCE((SELECT array_agg(x.action ORDER BY x.ord)
                            FROM (SELECT t.v #>> '{}' AS action, t.ord
                                    FROM jsonb_array_elements(w.entry -> 'actions')
                                           WITH ORDINALITY AS t(v, ord)
                                   WHERE jsonb_typeof(t.v) = 'string' AND t.ord <= 100) AS x),
                         ARRAY[]::text[])
              ELSE ARRAY['create', 'show', 'list', 'fact', 'state', 'handoff', 'update'] END
    FROM registry.agent a
    JOIN registry.agent_definition d
      ON d.agent_id = a.id AND d.version = a.active_definition_version
   CROSS JOIN LATERAL (
     SELECT e AS entry
       FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
                   ELSE '[]'::jsonb END) WITH ORDINALITY AS t(e, ord)
      WHERE e ->> 'tool_id' = 'work_item'
      ORDER BY ord
      LIMIT 1) AS w
   WHERE jsonb_typeof(d.spec) = 'object'
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_grants = ROW_COUNT;
  RAISE NOTICE '0284: work_item tool added to % agents; % allow grants written', v_agents, v_grants;
END
$$;

DROP TABLE pg_temp.work_item_backfill;
DROP FUNCTION pg_temp.backfill_ulid();

ALTER TABLE runtime.user_tool_defaults FORCE ROW LEVEL SECURITY;
ALTER TABLE policy."grant" FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.deployment FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent FORCE ROW LEVEL SECURITY;
