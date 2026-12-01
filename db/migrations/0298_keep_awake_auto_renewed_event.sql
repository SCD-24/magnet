-- Owning component: computer-runtime (event_log policy; re-created, idempotent).
-- Refs #1306 (L1 of #1299). Every keep-awake renewal the Computer Runtime makes without the agent
-- (a due check whose program log changed) now appends one computer.keep_awake_auto_renewed in the
-- same transaction as the guarded update: {vm_id, agent_id, name, task_id, previous_check_at,
-- check_at, renewals}, trust system, source computer-runtime, agent_id and task_id NULL like
-- computer.keep_awake_check_due. It is an audit record for the user and the billing view; no
-- service subscribes to it, so runtime_subscriber_read is left alone.

-- computer_service_insert_types as last re-created (0160) with computer.keep_awake_auto_renewed added.
DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;
CREATE POLICY computer_service_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO computer_service
  WITH CHECK (
    (type IN ('computer.state_changed', 'computer.control_changed', 'computer.settings_changed',
              'computer.action_executed', 'computer.action_refused', 'computer.deleted',
              'computer.package_offer_opened', 'computer.packages_reinstalled',
              'computer.packages_reinstall_failed', 'tool.outcome',
              'computer.keep_awake_check_due', 'computer.wake_fired',
              'computer.programs_restored', 'computer.keep_awake_auto_renewed')
      AND trust = 'system' AND source = 'computer-runtime')
    OR (type LIKE 'shared_file.%' AND trust = 'untrusted' AND source LIKE 'agent:%')
  );
