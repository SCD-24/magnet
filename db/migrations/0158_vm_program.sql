-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- Background programs an agent started on a VM, kept so they can be started again after the VM
-- cold boots (reset, lost VMM, renewal): one row per VM, agent and program name, written when a
-- start_program ran. args holds the exact start_program input arguments, ready to replay; name,
-- command, desktop and keep_awake_minutes are copied out of them so a plain query can compare
-- them. A re-record of the same name replaces the spec, task and decision and keeps the restart
-- counters: restart_count restarts since restarts_window_start, capped per rolling window by the
-- runtime in one guarded UPDATE. Same owner, row-level security and grants as
-- computer.program_keep_awake (0137); a VM's rows go with it.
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

-- Policy Guard reads the rows (tenant_isolation still applies: it sets app.user_id) to let a
-- restart continuation start the same program again, as it reads computer.control_lock (0034).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'policy_owner') THEN
    GRANT USAGE ON SCHEMA computer TO policy_owner;
    GRANT SELECT ON computer.vm_program TO policy_owner;
  END IF;
END
$$;
