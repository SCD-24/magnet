CREATE TABLE IF NOT EXISTS computer.vm_program (
  vm_id public.ulid NOT NULL REFERENCES computer.vm (id) ON DELETE CASCADE,
  agent_id public.ulid NOT NULL,
  user_id public.ulid NOT NULL,
  name text NOT NULL,
  command text NOT NULL,
  desktop boolean NOT NULL DEFAULT false,
  keep_awake_minutes integer,
  args jsonb NOT NULL,
  started_by_task_id public.ulid NOT NULL,
  decision_id public.ulid,
  restart_count integer NOT NULL DEFAULT 0 CHECK (restart_count >= 0),
  restarts_window_start timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (vm_id, agent_id, name)
);
ALTER TABLE computer.vm_program OWNER TO computer_owner;
ALTER TABLE computer.vm_program ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.vm_program FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.vm_program;
CREATE POLICY tenant_isolation ON computer.vm_program
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON computer.vm_program TO computer_service;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'policy_owner') THEN
    GRANT USAGE ON SCHEMA computer TO policy_owner;
    GRANT SELECT ON computer.vm_program TO policy_owner;
  END IF;
END
$$;
