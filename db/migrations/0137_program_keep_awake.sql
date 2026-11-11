-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- Keep-awake check times of background programs: one row per VM, agent and program name, written
-- when a start_program with keep_awake_minutes or a keep_program_awake was answered by the daemon.
-- The idle scan keeps the RUNNING VM awake while the program runs and its check is not overdue
-- (check_at, epoch seconds), and when the check is due asks the agent once: it sets notified_at
-- (epoch seconds, 0 while not asked) and appends computer.keep_awake_check_due in one transaction.
-- No answer within the grace time ends the hold. Same owner, row-level security, policies and grants
-- as computer.vm_program_owner (0102); a VM's rows go with it.
CREATE TABLE IF NOT EXISTS computer.program_keep_awake (
  vm_id public.ulid NOT NULL REFERENCES computer.vm (id) ON DELETE CASCADE,
  agent_id public.ulid NOT NULL,
  user_id public.ulid NOT NULL,
  name text NOT NULL,
  task_id public.ulid NOT NULL,
  check_at bigint NOT NULL,
  notified_at bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (vm_id, agent_id, name)
);
ALTER TABLE computer.program_keep_awake OWNER TO computer_owner;
ALTER TABLE computer.program_keep_awake ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.program_keep_awake FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.program_keep_awake;
CREATE POLICY tenant_isolation ON computer.program_keep_awake
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
-- As idle_scan on computer.vm_program_owner (0102): only inside a SECURITY DEFINER scan.
DROP POLICY IF EXISTS idle_scan ON computer.program_keep_awake;
CREATE POLICY idle_scan ON computer.program_keep_awake
  FOR SELECT TO computer_owner USING (current_user = 'computer_owner');
GRANT SELECT, INSERT, UPDATE, DELETE ON computer.program_keep_awake TO computer_service;

CREATE INDEX IF NOT EXISTS program_keep_awake_agent_idx
  ON computer.program_keep_awake (user_id, agent_id);

-- computer_service_insert_types as last re-created (0113) with computer.keep_awake_check_due added.
DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;
CREATE POLICY computer_service_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO computer_service
  WITH CHECK (
    (type IN ('computer.state_changed', 'computer.control_changed', 'computer.settings_changed',
              'computer.action_executed', 'computer.action_refused', 'computer.deleted',
              'computer.package_offer_opened', 'computer.packages_reinstalled',
              'computer.packages_reinstall_failed', 'tool.outcome',
              'computer.keep_awake_check_due')
      AND trust = 'system' AND source = 'computer-runtime')
    OR (type LIKE 'shared_file.%' AND trust = 'untrusted' AND source LIKE 'agent:%')
  );
