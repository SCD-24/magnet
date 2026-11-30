-- Owning component: operational-store (per-thread state for slash commands; additive, idempotent).
-- One row per thread (an agent chat or a room: a room id is its thread id, 0030) holds what the
-- slash commands set on it: title, archive, goal, the compaction summary and the fork origin.
-- A missing row means none of these is set.
-- 1. runtime.thread_state, tenant-scoped like runtime.room (0030): RLS forced, tenant_isolation
--    on user_id, and the WITH CHECK also requires a non-NULL agent_id to be one of the user's
--    agents (agent_id is NULL for a room thread). The check reads registry.agent as the invoking
--    role, so both writers hold SELECT (id, owner_id) on it.
-- 2. summary_until: turns with created_at <= summary_until are replaced by summary when the
--    thread history is built for the model. parent_thread_id / parent_cutoff_at: a forked
--    thread shows its parent's history up to the cutoff.
-- 3. Writers, INSERT and UPDATE column-scoped: platform_api_threads (new role, one per feature
--    as for the other Platform API roles) inserts thread_id, user_id, agent_id, title,
--    archived_at, goal and parent_*, and updates title, archived_at, goal, parent_*, version and
--    updated_at; runtime_service (agent-runtime) inserts thread_id, user_id, agent_id, summary
--    and summary_until, and updates summary, summary_until, version and updated_at. Both read
--    whole rows. Rows are never deleted by a service role.
-- 4. Readers, SELECT column-scoped: memory_engine_reader reads the summary and fork columns (to
--    build a thread's turns); event_ingestion_writer reads thread_id, user_id and archived_at
--    (whether a thread is archived). Neither reads title or goal.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_threads') THEN
    CREATE ROLE platform_api_threads NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'platform_api_threads', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_api_threads TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS runtime.thread_state (
  thread_id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  agent_id public.ulid,
  title text CHECK (title IS NULL OR char_length(title) <= 120),
  archived_at timestamptz,
  goal text CHECK (goal IS NULL OR char_length(goal) <= 2000),
  summary text,
  summary_until timestamptz,
  parent_thread_id public.ulid,
  parent_cutoff_at timestamptz,
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (thread_id, user_id)
);
CREATE INDEX IF NOT EXISTS thread_state_user_agent_idx
  ON runtime.thread_state (user_id, agent_id, archived_at);

ALTER TABLE runtime.thread_state OWNER TO runtime_owner;
ALTER TABLE runtime.thread_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.thread_state FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.thread_state;
CREATE POLICY tenant_isolation ON runtime.thread_state
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (
    user_id = current_setting('app.user_id', true)
    AND (
      agent_id IS NULL
      OR agent_id IN (
        SELECT id FROM registry.agent WHERE owner_id = current_setting('app.user_id', true))
    )
  );

GRANT USAGE ON SCHEMA runtime TO platform_api_threads, runtime_service, memory_engine_reader,
  event_ingestion_writer;
GRANT USAGE ON SCHEMA registry TO platform_api_threads, runtime_service;
GRANT SELECT (id, owner_id) ON registry.agent TO platform_api_threads, runtime_service;

GRANT SELECT ON runtime.thread_state TO platform_api_threads, runtime_service;
GRANT INSERT (thread_id, user_id, agent_id, title, archived_at, goal, parent_thread_id,
  parent_cutoff_at) ON runtime.thread_state TO platform_api_threads;
GRANT INSERT (thread_id, user_id, agent_id, summary, summary_until)
  ON runtime.thread_state TO runtime_service;
GRANT UPDATE (title, archived_at, goal, parent_thread_id, parent_cutoff_at, version, updated_at)
  ON runtime.thread_state TO platform_api_threads;
GRANT UPDATE (summary, summary_until, version, updated_at)
  ON runtime.thread_state TO runtime_service;
GRANT SELECT (thread_id, agent_id, summary, summary_until, parent_thread_id, parent_cutoff_at)
  ON runtime.thread_state TO memory_engine_reader;
GRANT SELECT (thread_id, user_id, archived_at) ON runtime.thread_state TO event_ingestion_writer;

-- Dev service role inherits the NOLOGIN role, only where it exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    GRANT platform_api_threads TO magnet_platform_api;
  END IF;
END
$$;
