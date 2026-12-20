DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'brain_writer') THEN
    CREATE ROLE brain_writer NOLOGIN;
  END IF;
  -- Same as 0012: keep SET (tests SET ROLE into it) but drop INHERIT for the migrator.
  IF pg_has_role(current_user, 'brain_writer', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT brain_writer TO %I WITH INHERIT FALSE, SET TRUE', current_user);
  END IF;
END
$$;

CREATE SCHEMA IF NOT EXISTS brain;
ALTER SCHEMA brain OWNER TO memory_owner;

CREATE TABLE IF NOT EXISTS brain.setting (
  user_id public.ulid NOT NULL,
  agent_id public.ulid,
  mode text NOT NULL CHECK (mode IN ('off', 'shadow', 'on'))
);
CREATE UNIQUE INDEX IF NOT EXISTS setting_user_agent_key
  ON brain.setting (user_id, COALESCE(agent_id::text, ''));

CREATE TABLE IF NOT EXISTS brain.job_state (
  user_id public.ulid PRIMARY KEY,
  last_event_id public.ulid,
  learn_from timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS brain.base_rate (
  user_id public.ulid NOT NULL,
  key_level text NOT NULL CHECK (key_level IN ('tool', 'program', 'subcommand', 'shape')),
  key text NOT NULL,
  window_start timestamptz NOT NULL,
  observations int NOT NULL DEFAULT 0,
  successes int NOT NULL DEFAULT 0,
  duration_ms_p50 int,
  result_bytes_p50 int,
  PRIMARY KEY (user_id, key_level, key)
);

CREATE TABLE IF NOT EXISTS brain.lesson (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  tool text NOT NULL,
  program text,
  subcommand text,
  shape_key text NOT NULL,
  error_class text,
  kind text NOT NULL CHECK (kind IN ('fix', 'order', 'substitute', 'dead_end', 'cheaper')),
  fix jsonb NOT NULL DEFAULT '{}'::jsonb,
  state text NOT NULL DEFAULT 'candidate'
    CHECK (state IN ('candidate', 'active', 'strong', 'archived')),
  pinned boolean NOT NULL DEFAULT false,
  deleted_at timestamptz,
  user_text text,
  tasks_seen int NOT NULL DEFAULT 0,
  worked int NOT NULL DEFAULT 0,
  failed int NOT NULL DEFAULT 0,
  failed_in_row int NOT NULL DEFAULT 0,
  first_seen timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now(),
  last_used timestamptz,
  clean_evidence boolean NOT NULL DEFAULT false,
  version int NOT NULL DEFAULT 1,
  CONSTRAINT lesson_identity UNIQUE NULLS NOT DISTINCT (user_id, shape_key, error_class, kind, fix)
);

CREATE TABLE IF NOT EXISTS brain.lesson_evidence (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  lesson_id public.ulid NOT NULL REFERENCES brain.lesson (id) ON DELETE CASCADE,
  task_id public.ulid NOT NULL,
  event_id public.ulid NOT NULL,
  outcome text NOT NULL,
  occurred_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS brain.served (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  task_id public.ulid NOT NULL,
  lesson_id public.ulid NOT NULL REFERENCES brain.lesson (id) ON DELETE CASCADE,
  stage text NOT NULL CHECK (stage IN ('after_error', 'before_call')),
  mode text NOT NULL CHECK (mode IN ('shadow', 'on')),
  served_at timestamptz NOT NULL DEFAULT now(),
  followed boolean,
  worked boolean,
  matched_own_recovery boolean
);

ALTER TABLE brain.setting OWNER TO memory_owner;
ALTER TABLE brain.job_state OWNER TO memory_owner;
ALTER TABLE brain.base_rate OWNER TO memory_owner;
ALTER TABLE brain.lesson OWNER TO memory_owner;
ALTER TABLE brain.lesson_evidence OWNER TO memory_owner;
ALTER TABLE brain.served OWNER TO memory_owner;

ALTER TABLE brain.setting ENABLE ROW LEVEL SECURITY;
ALTER TABLE brain.setting FORCE ROW LEVEL SECURITY;
ALTER TABLE brain.job_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE brain.job_state FORCE ROW LEVEL SECURITY;
ALTER TABLE brain.base_rate ENABLE ROW LEVEL SECURITY;
ALTER TABLE brain.base_rate FORCE ROW LEVEL SECURITY;
ALTER TABLE brain.lesson ENABLE ROW LEVEL SECURITY;
ALTER TABLE brain.lesson FORCE ROW LEVEL SECURITY;
ALTER TABLE brain.lesson_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE brain.lesson_evidence FORCE ROW LEVEL SECURITY;
ALTER TABLE brain.served ENABLE ROW LEVEL SECURITY;
ALTER TABLE brain.served FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON brain.setting;
CREATE POLICY tenant_isolation ON brain.setting
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
DROP POLICY IF EXISTS tenant_isolation ON brain.job_state;
CREATE POLICY tenant_isolation ON brain.job_state
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
DROP POLICY IF EXISTS tenant_isolation ON brain.base_rate;
CREATE POLICY tenant_isolation ON brain.base_rate
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
DROP POLICY IF EXISTS tenant_isolation ON brain.lesson;
CREATE POLICY tenant_isolation ON brain.lesson
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
DROP POLICY IF EXISTS tenant_isolation ON brain.lesson_evidence;
CREATE POLICY tenant_isolation ON brain.lesson_evidence
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
DROP POLICY IF EXISTS tenant_isolation ON brain.served;
CREATE POLICY tenant_isolation ON brain.served
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT USAGE ON SCHEMA brain TO brain_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  brain.setting, brain.job_state, brain.base_rate, brain.lesson, brain.lesson_evidence,
  brain.served
  TO brain_writer;

GRANT USAGE ON SCHEMA event_log TO memory_engine_reader;
GRANT SELECT ON event_log.event TO memory_engine_reader;
DROP POLICY IF EXISTS brain_reader_event_types ON event_log.event;
CREATE POLICY brain_reader_event_types ON event_log.event
  AS RESTRICTIVE FOR SELECT TO memory_engine_reader
  USING (
    type IN (
      'tool.outcome',
      'task.completed',
      'task.failed',
      'approval.decided',
      'computer.control_changed'
    )
  );

DROP POLICY IF EXISTS memory_owner_read ON brain.setting;
CREATE POLICY memory_owner_read ON brain.setting
  FOR SELECT TO memory_owner USING (current_user = 'memory_owner');

CREATE OR REPLACE FUNCTION brain.list_enabled_users(p_limit integer)
RETURNS TABLE (user_id public.ulid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, brain, public
AS $$
  SELECT DISTINCT s.user_id
  FROM brain.setting s
  WHERE s.mode <> 'off'
  ORDER BY s.user_id
  LIMIT GREATEST(p_limit, 1)
$$;
ALTER FUNCTION brain.list_enabled_users(integer) OWNER TO memory_owner;
REVOKE ALL ON FUNCTION brain.list_enabled_users(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION brain.list_enabled_users(integer) TO memory_owner, brain_writer;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_memory_engine') THEN
    GRANT brain_writer TO magnet_memory_engine;
  END IF;
END
$$;
