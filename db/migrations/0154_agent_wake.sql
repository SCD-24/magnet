-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- wake_when v0: one row per wake an agent registered on its VM, either a plain timer or a wait on a
-- named background program. Times are epoch seconds; fired_at is 0 while the wake is pending, and is
-- set together with fired_reason when it fires or is cancelled. A fired wake appends
-- computer.wake_fired; a cancelled one appends nothing. No command text is stored.
-- Same owner, row-level security, policies and grants as computer.program_keep_awake (0137); a VM's
-- rows go with it.
CREATE TABLE IF NOT EXISTS computer.agent_wake (
  id public.ulid PRIMARY KEY,
  vm_id public.ulid NOT NULL REFERENCES computer.vm (id) ON DELETE CASCADE,
  agent_id public.ulid NOT NULL,
  user_id public.ulid NOT NULL,
  -- The task that registered the wake.
  task_id public.ulid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('timer', 'program')),
  program_name text,
  -- Agent-written, untrusted; the bound is WAKE_NOTE_MAX_LENGTH in packages/runtime-contracts.
  note text NOT NULL CHECK (char_length(note) <= 500),
  deadline_at bigint NOT NULL,
  created_at bigint NOT NULL DEFAULT extract(epoch FROM now())::bigint,
  fired_at bigint NOT NULL DEFAULT 0,
  fired_reason text CHECK (fired_reason IN ('condition', 'timeout', 'vm_restarted', 'cancelled')),
  -- A wake is pending (fired_at 0, no reason) or ended (both set); never half of each.
  CONSTRAINT agent_wake_fired_reason_set CHECK ((fired_at = 0) = (fired_reason IS NULL))
);
ALTER TABLE computer.agent_wake OWNER TO computer_owner;
ALTER TABLE computer.agent_wake ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.agent_wake FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.agent_wake;
CREATE POLICY tenant_isolation ON computer.agent_wake
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
-- As idle_scan on computer.program_keep_awake (0137): only inside a SECURITY DEFINER scan.
DROP POLICY IF EXISTS idle_scan ON computer.agent_wake;
CREATE POLICY idle_scan ON computer.agent_wake
  FOR SELECT TO computer_owner USING (current_user = 'computer_owner');
GRANT SELECT, INSERT, UPDATE, DELETE ON computer.agent_wake TO computer_service;

-- Per-agent pending counts (fired_at = 0) and rolling-24h fired counts (fired_at > since), under RLS.
CREATE INDEX IF NOT EXISTS agent_wake_agent_idx
  ON computer.agent_wake (user_id, agent_id, fired_at);
-- Cancelling the pending wakes of a cancelled task.
CREATE INDEX IF NOT EXISTS agent_wake_task_pending_idx
  ON computer.agent_wake (user_id, task_id) WHERE fired_at = 0;
-- The sweep's deadline order over pending wakes (list_pending_wakes below).
CREATE INDEX IF NOT EXISTS agent_wake_deadline_pending_idx
  ON computer.agent_wake (deadline_at, id) WHERE fired_at = 0;
-- The ON DELETE CASCADE from computer.vm and per-VM lookups after a restart.
CREATE INDEX IF NOT EXISTS agent_wake_vm_idx ON computer.agent_wake (vm_id);

-- The wake sweep: pending wakes across tenants, by deadline, one page after (p_after_deadline,
-- p_after_id). Returns only ids and scheduling fields; the runtime reads the rest in the tenant.
CREATE OR REPLACE FUNCTION computer.list_pending_wakes(
  p_after_deadline bigint, p_after_id text, p_limit int)
RETURNS TABLE (id public.ulid, user_id public.ulid, vm_id public.ulid, agent_id public.ulid,
               kind text, deadline_at bigint)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, computer
AS $$
  SELECT w.id, w.user_id, w.vm_id, w.agent_id, w.kind, w.deadline_at
  FROM computer.agent_wake w
  WHERE w.fired_at = 0 AND (w.deadline_at, w.id::text) > (p_after_deadline, p_after_id)
  ORDER BY w.deadline_at, w.id
  LIMIT p_limit
$$;
ALTER FUNCTION computer.list_pending_wakes(bigint, text, int) OWNER TO computer_owner;
REVOKE EXECUTE ON FUNCTION computer.list_pending_wakes(bigint, text, int) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.list_pending_wakes(bigint, text, int) TO computer_service;

-- computer_service_insert_types as last re-created (0137) with computer.wake_fired added.
DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;
CREATE POLICY computer_service_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO computer_service
  WITH CHECK (
    (type IN ('computer.state_changed', 'computer.control_changed', 'computer.settings_changed',
              'computer.action_executed', 'computer.action_refused', 'computer.deleted',
              'computer.package_offer_opened', 'computer.packages_reinstalled',
              'computer.packages_reinstall_failed', 'tool.outcome',
              'computer.keep_awake_check_due', 'computer.wake_fired')
      AND trust = 'system' AND source = 'computer-runtime')
    OR (type LIKE 'shared_file.%' AND trust = 'untrusted' AND source LIKE 'agent:%')
  );

-- runtime_subscriber_read as last re-created (0148) with computer.wake_fired added: agent-runtime's
-- wake subscriber reads it across tenants, and without it would silently read nothing (see 0138).
-- Reads inside a tenant context still pass through tenant_isolation, unchanged.
DROP POLICY IF EXISTS runtime_subscriber_read ON event_log.event;
CREATE POLICY runtime_subscriber_read ON event_log.event
  FOR SELECT TO runtime_service
  USING (
    type IN (
      'message.received',
      'agent.message',
      'agent.reply',
      'task.failed',
      'approval.decided',
      'room.pause_resumed',
      'computer.control_changed',
      'agent.deleted',
      'computer.keep_awake_check_due',
      'task.cancel_requested',
      'computer.wake_fired'
    )
  );
