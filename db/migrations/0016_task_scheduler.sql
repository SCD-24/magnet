-- Owning component: operational-store (task-scheduler access; additive).
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['scheduler_service'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN', r);
    END IF;
    -- Keep SET (tests SET ROLE into it) but drop INHERIT so the RESTRICTIVE
    -- insert policy below does not bind the migrator.
    IF pg_has_role(current_user, r, 'USAGE')
       AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      EXECUTE format('GRANT %I TO %I WITH INHERIT FALSE, SET TRUE', r, current_user);
    END IF;
  END LOOP;
END
$$;

-- scheduling.trigger: tenant_isolation still governs writes; the scheduler
-- additionally scans all tenants' triggers without app.user_id.
GRANT USAGE ON SCHEMA scheduling TO scheduler_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON scheduling."trigger" TO scheduler_service;
DROP POLICY IF EXISTS scheduler_read ON scheduling."trigger";
CREATE POLICY scheduler_read ON scheduling."trigger"
  FOR SELECT TO scheduler_service USING (true);
CREATE INDEX IF NOT EXISTS trigger_next_fire_at_idx
  ON scheduling."trigger" (next_fire_at) WHERE kind = 'schedule';
CREATE INDEX IF NOT EXISTS trigger_agent_id_idx ON scheduling."trigger" (agent_id);
CREATE INDEX IF NOT EXISTS trigger_user_kind_event_idx
  ON scheduling."trigger" (user_id, kind) WHERE kind = 'event';

-- event_log.event: tenant_isolation (PUBLIC, permissive) already admits
-- tenant-scoped inserts; the RESTRICTIVE policy narrows scheduler_service only.
GRANT USAGE ON SCHEMA event_log TO scheduler_service;
GRANT SELECT, INSERT ON event_log.event TO scheduler_service;
DROP POLICY IF EXISTS scheduler_insert_types ON event_log.event;
CREATE POLICY scheduler_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO scheduler_service
  WITH CHECK (
    type IN ('trigger.fired', 'task.created')
    AND trust = 'system'
    AND source = 'task-scheduler'
  );
DROP POLICY IF EXISTS scheduler_subscriber_read ON event_log.event;
CREATE POLICY scheduler_subscriber_read ON event_log.event
  FOR SELECT TO scheduler_service USING (true);

-- runtime: the scheduler creates tasks (runtime.task.requested_by = 'scheduler';
-- the column is free text, so no constraint change) and holds its own cursor.
GRANT USAGE ON SCHEMA runtime TO scheduler_service;
GRANT SELECT, INSERT ON runtime.task TO scheduler_service;
GRANT SELECT, INSERT, UPDATE ON runtime.subscription_cursor TO scheduler_service;

-- registry: agent and agent_definition are FORCE RLS keyed on app.user_id.
-- list_trigger_sources (SECURITY DEFINER, owned by registry_owner) enumerates
-- active agents across tenants; the current_user check holds only inside it
-- (or an explicit SET ROLE), never in an ordinary tenant session.
DROP POLICY IF EXISTS registry_owner_read ON registry.agent;
CREATE POLICY registry_owner_read ON registry.agent
  FOR SELECT TO registry_owner USING (current_user = 'registry_owner');
DROP POLICY IF EXISTS registry_owner_read ON registry.agent_definition;
CREATE POLICY registry_owner_read ON registry.agent_definition
  FOR SELECT TO registry_owner USING (current_user = 'registry_owner');

CREATE OR REPLACE FUNCTION registry.list_trigger_sources(p_after public.ulid, p_limit int)
RETURNS TABLE (agent_id public.ulid, user_id public.ulid, definition_version int, triggers jsonb)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, registry, public
AS $$
  SELECT a.id, a.owner_id, a.active_definition_version,
    COALESCE(d.spec->'triggers', '{}'::jsonb)
  FROM registry.agent a
  JOIN registry.agent_definition d
    ON d.agent_id = a.id AND d.version = a.active_definition_version
  WHERE a.status = 'active' AND (p_after IS NULL OR a.id > p_after)
  ORDER BY a.id
  LIMIT LEAST(GREATEST(p_limit, 1), 500)
$$;
ALTER FUNCTION registry.list_trigger_sources(public.ulid, int) OWNER TO registry_owner;
REVOKE ALL ON FUNCTION registry.list_trigger_sources(public.ulid, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry.list_trigger_sources(public.ulid, int) TO registry_service;

-- Dev service role inherits the NOLOGIN role, only where it exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_task_scheduler') THEN
    GRANT scheduler_service TO magnet_task_scheduler;
  END IF;
END
$$;
