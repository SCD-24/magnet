-- Owning component: operational-store (routines contract; additive, idempotent).
-- A routine is a user-defined, named prompt an agent runs on a cron schedule or when a
-- matching event arrives. Platform API manages routines; the scheduler reads them.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_routines') THEN
    CREATE ROLE platform_api_routines NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'platform_api_routines', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_api_routines TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS scheduling.routine (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  kind text NOT NULL CHECK (kind IN ('schedule', 'event')),
  cron text CHECK (cron IS NULL OR char_length(cron) BETWEEN 1 AND 256),
  timezone text NOT NULL DEFAULT 'UTC' CHECK (char_length(timezone) BETWEEN 1 AND 64),
  event_filter jsonb,
  prompt text NOT NULL CHECK (char_length(prompt) >= 1 AND octet_length(prompt) <= 16384),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT routine_schedule_needs_cron CHECK (kind <> 'schedule' OR cron IS NOT NULL),
  CONSTRAINT routine_event_needs_filter CHECK (kind <> 'event' OR event_filter IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS routine_user_agent_idx
  ON scheduling.routine (user_id, agent_id, id DESC);

ALTER TABLE scheduling.routine OWNER TO scheduling_owner;
ALTER TABLE scheduling.routine ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduling.routine FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON scheduling.routine;
CREATE POLICY tenant_isolation ON scheduling.routine
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (
    user_id = current_setting('app.user_id', true)
    AND agent_id IN (
      SELECT id FROM registry.agent WHERE owner_id = current_setting('app.user_id', true))
  );
-- The scheduler scans every tenant's routines without app.user_id.
DROP POLICY IF EXISTS scheduler_read ON scheduling.routine;
CREATE POLICY scheduler_read ON scheduling.routine
  FOR SELECT TO scheduler_service USING (true);

-- Links from fired work back to the routine that produced it.
ALTER TABLE scheduling."trigger" ADD COLUMN IF NOT EXISTS routine_id public.ulid;
ALTER TABLE runtime.task ADD COLUMN IF NOT EXISTS routine_id public.ulid;
CREATE INDEX IF NOT EXISTS task_routine_idx
  ON runtime.task (user_id, routine_id, id DESC) WHERE routine_id IS NOT NULL;

-- Grants. The WITH CHECK above reads registry.agent as the invoking role.
GRANT USAGE ON SCHEMA scheduling TO platform_api_reader, platform_api_routines, scheduler_service;
GRANT USAGE ON SCHEMA registry TO platform_api_routines;
GRANT SELECT (id, owner_id) ON registry.agent TO platform_api_routines;
GRANT SELECT ON scheduling.routine TO platform_api_reader, scheduler_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON scheduling.routine TO platform_api_routines;

-- Dev service role inherits the NOLOGIN role, only where it exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    GRANT platform_api_routines TO magnet_platform_api;
  END IF;
END
$$;
