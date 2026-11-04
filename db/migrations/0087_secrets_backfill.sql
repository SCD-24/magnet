-- Owning component: operational-store (backfill of the registry and policy schemas; idempotent).
-- Gives every existing agent the `secrets` first-party tool. 0086 added the tool but did not put
-- it on existing agents. For each agent, archived ones included so a restored agent has the tool,
-- whose active definition has no `secrets` entry in spec.tools (spec.tools missing or not an
-- array counts as empty):
-- 1. A new definition version at max(version) + 1 (a rollback can leave higher versions than the
--    active one): the active spec with { tool_id: 'secrets', version: 1, actions: ['request',
--    'list'] } appended to spec.tools and every other key kept. risky is true, as for any change
--    to the tool set (setAgentToolsTx); created_by is this migration.
-- 2. registry.agent.active_definition_version moves to it, and a registry.deployment row
--    (kind 'deploy', previous_version = the old active version, eval_status
--    'acknowledged_unevaluated' as an acknowledged tool-set change, deployed_by this migration)
--    records it, as definition-store.ts activate does.
-- Then, for every such agent whose active definition has `secrets` (including one that already had
-- it): the allow grant syncFirstPartyGrants adds, kept as is when a grant exists. `secrets` has no
-- default delete rule, so no policy_rule rows. Old definition versions are never touched (rows are
-- immutable). Tasks pin their own definition version, so a running task keeps the version it
-- started on, as after a normal deploy. No secret value is stored.
-- As in 0064, FORCE RLS is lifted only for the backfill (the migrator has no app.user_id) on the
-- four tables written or read here, and restored in this same transaction.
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

DROP TABLE IF EXISTS pg_temp.secrets_backfill;
CREATE TEMP TABLE secrets_backfill AS
SELECT a.id AS agent_id, a.owner_id, a.active_definition_version AS old_version,
       (SELECT max(m.version) FROM registry.agent_definition m WHERE m.agent_id = a.id) + 1
         AS new_version,
       d.spec || jsonb_build_object('tools',
         CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
              ELSE '[]'::jsonb END
         || jsonb_build_array(jsonb_build_object(
              'tool_id', 'secrets', 'version', 1, 'actions', jsonb_build_array('request', 'list'))))
         AS new_spec
  FROM registry.agent a
  JOIN registry.agent_definition d
    ON d.agent_id = a.id AND d.version = a.active_definition_version
 WHERE jsonb_typeof(d.spec) = 'object'
   AND NOT EXISTS (
     SELECT 1 FROM jsonb_array_elements(
       CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
            ELSE '[]'::jsonb END) AS e
      WHERE e ->> 'tool_id' = 'secrets');

INSERT INTO registry.agent_definition (agent_id, version, spec, created_at, created_by, risky)
SELECT b.agent_id, b.new_version, b.new_spec, now(), 'migration:0087_secrets_backfill', true
  FROM pg_temp.secrets_backfill b;

INSERT INTO registry.deployment
  (id, agent_id, owner_id, version, kind, previous_version, eval_status, deployed_by)
SELECT pg_temp.backfill_ulid(), b.agent_id, b.owner_id, b.new_version, 'deploy', b.old_version,
       'acknowledged_unevaluated', 'migration:0087_secrets_backfill'
  FROM pg_temp.secrets_backfill b;

UPDATE registry.agent a SET active_definition_version = b.new_version
  FROM pg_temp.secrets_backfill b
 WHERE a.id = b.agent_id;

INSERT INTO policy."grant" (agent_id, tool_id, mode, user_id)
SELECT a.id, 'secrets', 'allow', a.owner_id
  FROM registry.agent a
  JOIN registry.agent_definition d
    ON d.agent_id = a.id AND d.version = a.active_definition_version
 WHERE jsonb_typeof(d.spec) = 'object'
   AND EXISTS (
     SELECT 1 FROM jsonb_array_elements(
       CASE WHEN jsonb_typeof(d.spec -> 'tools') = 'array' THEN d.spec -> 'tools'
            ELSE '[]'::jsonb END) AS e
      WHERE e ->> 'tool_id' = 'secrets')
ON CONFLICT DO NOTHING;

DROP TABLE pg_temp.secrets_backfill;
DROP FUNCTION pg_temp.backfill_ulid();

ALTER TABLE policy."grant" FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.deployment FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent_definition FORCE ROW LEVEL SECURITY;
ALTER TABLE registry.agent FORCE ROW LEVEL SECURITY;
