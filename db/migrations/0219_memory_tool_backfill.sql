-- Owning component: operational-store (backfill of the registry and policy schemas; idempotent)
-- Input F-R1: gives every existing agent the `memory` first-party tool, now a default tool of a
-- new agent. For each agent, archived ones included so a restored agent has the tool, whose
-- active definition has no `memory` entry in spec.tools (spec.tools missing or not an array
-- counts as empty; a spec that is not an object is skipped):
-- 1. A new definition version at max(version) + 1 (a rollback can leave higher versions than the
--    active one): the active spec with { tool_id: 'memory', version: 1, actions: ['search'] }
--    appended to spec.tools and every other key kept, spec.setup included as it is. risky is
--    true, as for any change to the tool set (setAgentToolsTx); created_by is this migration.
-- 2. registry.agent.active_definition_version moves to it, and a registry.deployment row
--    (kind 'deploy', previous_version = the old active version, eval_status
--    'acknowledged_unevaluated' as an acknowledged tool-set change, deployed_by this migration)
--    records it, as definition-store.ts activate does.
-- Then, for every agent whose active definition has `memory` (including one that already had
-- it): the allow grant syncFirstPartyGrants adds, kept as is when a grant of any mode exists.
-- `memory` has no default always-ask rule (DEFAULT_ASK_RULES of first-party-grants.ts has none
-- for it), so no policy_rule rows. The `plan` tool, setups, skill settings and tool defaults are
-- not touched. Old definition versions are never touched (rows are immutable). Tasks pin their
-- own definition version, so a running task keeps the version it started on.
-- As in 0089, FORCE RLS is lifted only for the backfill (the migrator has no app.user_id) on the
-- four tables written or read here, and restored in this same transaction. The ALTER TABLE
-- statements hold ACCESS EXCLUSIVE locks on the four tables until commit.
-- It is safe to run a second time by hand with psql in one transaction (psql -1 -f): a pod of
-- the previous release creates agents without memory until it is replaced, and a second run
-- gives those the tool and changes nothing else.
-- On a lock timeout or a deadlock error nothing has changed; run the migration again.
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

DROP TABLE IF EXISTS pg_temp.memory_backfill;
CREATE TEMP TABLE memory_backfill AS
SELECT a.id AS agent_id, a.owner_id, a.active_definition_version AS old_version,
       (SELECT max(m.version) FROM registry.agent_definition m WHERE m.agent_id = a.id) + 1
         AS new_version,
       d.spec || jsonb_build_object('tools',
         CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
              ELSE '[]'::jsonb END
         || jsonb_build_array(jsonb_build_object(
              'tool_id', 'memory', 'version', 1, 'actions', jsonb_build_array('search'))))
         AS new_spec
  FROM registry.agent a
  JOIN registry.agent_definition d
    ON d.agent_id = a.id AND d.version = a.active_definition_version
 WHERE jsonb_typeof(d.spec) = 'object'
   AND NOT EXISTS (
     SELECT 1 FROM jsonb_array_elements(
       CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
            ELSE '[]'::jsonb END) AS e
      WHERE e ->> 'tool_id' = 'memory');

INSERT INTO registry.agent_definition (agent_id, version, spec, created_at, created_by, risky)
SELECT b.agent_id, b.new_version, b.new_spec, now(), 'migration:0219_memory_tool_backfill', true
  FROM pg_temp.memory_backfill b;

INSERT INTO registry.deployment
  (id, agent_id, owner_id, version, kind, previous_version, eval_status, deployed_by)
SELECT pg_temp.backfill_ulid(), b.agent_id, b.owner_id, b.new_version, 'deploy', b.old_version,
       'acknowledged_unevaluated', 'migration:0219_memory_tool_backfill'
  FROM pg_temp.memory_backfill b;

UPDATE registry.agent a SET active_definition_version = b.new_version
  FROM pg_temp.memory_backfill b
 WHERE a.id = b.agent_id;

DO $$
DECLARE
  v_agents bigint;
  v_grants bigint;
BEGIN
  SELECT count(*) INTO v_agents FROM pg_temp.memory_backfill;
  INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id)
  SELECT a.id, 'memory', 'allow', a.owner_id
    FROM registry.agent a
    JOIN registry.agent_definition d
      ON d.agent_id = a.id AND d.version = a.active_definition_version
   WHERE jsonb_typeof(d.spec) = 'object'
     AND EXISTS (
       SELECT 1 FROM jsonb_array_elements(
         CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
              ELSE '[]'::jsonb END) AS e
        WHERE e ->> 'tool_id' = 'memory')
  ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS v_grants = ROW_COUNT;
  RAISE NOTICE '0219: memory tool added to % agents; % allow grants written', v_agents, v_grants;
END
$$;

DROP TABLE pg_temp.memory_backfill;
DROP FUNCTION pg_temp.backfill_ulid();

ALTER TABLE policy."grant" FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.deployment FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent FORCE ROW LEVEL SECURITY;
