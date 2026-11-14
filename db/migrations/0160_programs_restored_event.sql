-- Owning component: computer-runtime (event_log policies; re-created, idempotent).
-- After a cold boot the Computer Runtime starts an agent's recorded programs (computer.vm_program,
-- 0158) again and appends one computer.programs_restored per agent: {vm_id, agent_id, restored,
-- failed: [{name, reason}], previous_task_id}, trust system, source computer-runtime, agent_id and
-- task_id NULL like computer.wake_fired. agent-runtime wakes the agent from it, reading it across
-- tenants, so it joins runtime_subscriber_read too (without it that read silently finds nothing,
-- see 0138).

-- computer_service_insert_types as last re-created (0154) with computer.programs_restored added.
DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;
CREATE POLICY computer_service_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO computer_service
  WITH CHECK (
    (type IN ('computer.state_changed', 'computer.control_changed', 'computer.settings_changed',
              'computer.action_executed', 'computer.action_refused', 'computer.deleted',
              'computer.package_offer_opened', 'computer.packages_reinstalled',
              'computer.packages_reinstall_failed', 'tool.outcome',
              'computer.keep_awake_check_due', 'computer.wake_fired',
              'computer.programs_restored')
      AND trust = 'system' AND source = 'computer-runtime')
    OR (type LIKE 'shared_file.%' AND trust = 'untrusted' AND source LIKE 'agent:%')
  );

-- runtime_subscriber_read as last re-created (0154) with computer.programs_restored added.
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
      'computer.wake_fired',
      'computer.programs_restored'
    )
  );
