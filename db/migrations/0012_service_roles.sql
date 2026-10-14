-- Owning component: operational-store (per-service least-privilege roles; additive).
-- Existing guard grants (0010) are left untouched. Tenant writes still need
-- app.user_id because every tenant_isolation policy continues to apply.
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY[
    'event_ingestion_writer', 'agent_worker_writer', 'platform_api_reader',
    'runtime_service', 'memory_engine_reader', 'registry_service'
  ] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN', r);
    END IF;
    -- createrole_self_grant gives the migrator INHERIT membership; the
    -- RESTRICTIVE insert policies below would then bind the migrator too.
    -- Keep SET (tests SET ROLE into these) but drop INHERIT.
    IF pg_has_role(current_user, r, 'USAGE')
       AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      EXECUTE format('GRANT %I TO %I WITH INHERIT FALSE, SET TRUE', r, current_user);
    END IF;
  END LOOP;
END
$$;

GRANT USAGE ON SCHEMA event_log TO
  event_ingestion_writer, agent_worker_writer, platform_api_reader, runtime_service;
GRANT USAGE ON SCHEMA history TO agent_worker_writer, memory_engine_reader;
GRANT USAGE ON SCHEMA memory TO memory_engine_reader;
GRANT USAGE ON SCHEMA runtime TO runtime_service;
GRANT USAGE ON SCHEMA registry TO registry_service;
-- Agent Registry's Principals RPC (used by Policy Guard) reads grants.
GRANT USAGE ON SCHEMA policy TO registry_service;
GRANT SELECT ON policy."grant" TO registry_service;
-- Platform API's task board reads tasks (tenant_isolation still applies).
GRANT USAGE ON SCHEMA runtime TO platform_api_reader;
GRANT SELECT ON runtime.task TO platform_api_reader;

-- event-log: writers may only append; readers may only read.
GRANT INSERT ON event_log.event TO event_ingestion_writer, agent_worker_writer, runtime_service;
GRANT SELECT ON event_log.event TO platform_api_reader, runtime_service;

-- Agent Worker may emit only model-call summaries and replies.
DROP POLICY IF EXISTS agent_worker_insert_types ON event_log.event;
CREATE POLICY agent_worker_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO agent_worker_writer
  WITH CHECK (type IN ('step.model_call', 'agent.reply') AND trust = 'untrusted');

-- Runtime may emit only task lifecycle events.
DROP POLICY IF EXISTS runtime_insert_types ON event_log.event;
CREATE POLICY runtime_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO runtime_service
  WITH CHECK (type LIKE 'task.%' AND trust = 'system');

-- Runtime's subscriber reads the stream across tenants.
DROP POLICY IF EXISTS runtime_subscriber_read ON event_log.event;
CREATE POLICY runtime_subscriber_read ON event_log.event
  FOR SELECT TO runtime_service USING (true);

-- history (Agent Worker writes turns; Memory Engine reads them).
GRANT INSERT, SELECT ON history.interaction_turn TO agent_worker_writer;
GRANT SELECT ON history.interaction_turn TO memory_engine_reader;
GRANT SELECT ON memory.memory_item TO memory_engine_reader;

-- runtime (subscription_cursor grants live in 0013, which creates the table).
GRANT SELECT, INSERT, UPDATE ON runtime.task TO runtime_service;

-- registry (EXECUTE on registry functions is granted in 0014).
GRANT SELECT, INSERT, UPDATE ON registry.agent, registry.agent_definition, registry."user"
  TO registry_service;
-- AgentAdmin: handles (expired reservations are deleted on claim), deployments, evals
-- (0011_registry_lifecycle) and agent requests.
GRANT SELECT, INSERT, UPDATE, DELETE ON registry.handle TO registry_service;
GRANT SELECT, INSERT ON registry.deployment TO registry_service;
GRANT SELECT, INSERT, UPDATE ON registry.definition_eval, registry.agent_request
  TO registry_service;

-- Dev service roles inherit the NOLOGIN roles, only where they exist.
DO $$
DECLARE
  pair text[];
BEGIN
  FOREACH pair SLICE 1 IN ARRAY ARRAY[
    ['event_ingestion_writer', 'magnet_event_ingestion'],
    ['platform_api_reader', 'magnet_platform_api'],
    ['runtime_service', 'magnet_runtime'],
    ['agent_worker_writer', 'magnet_agent_worker'],
    ['memory_engine_reader', 'magnet_memory_engine'],
    ['registry_service', 'magnet_agent_registry']
  ] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = pair[2]) THEN
      EXECUTE format('GRANT %I TO %I', pair[1], pair[2]);
    END IF;
  END LOOP;
END
$$;
