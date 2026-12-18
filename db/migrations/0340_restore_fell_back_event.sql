-- Owning component: computer-runtime (event_log policy; re-created, idempotent).
-- Refs #1, #8 (WP-1a2). When a snapshot restore comes up by a cold boot instead of loading the
-- snapshot (the snapshot was refused or rejected, or could not be resumed), and the reason is not
-- the routine identity renewal, the Computer Runtime appends one computer.restore_fell_back:
-- {vm_id, reason}, reason one of the closed set of ColdBootReason names (no message text, no
-- path), trust system, source computer-runtime, agent_id and task_id NULL like
-- computer.programs_restored. It is the audit record of a memory loss, and the contract of the
-- user notice that follows (WP-1b). No service reads it yet, so runtime_subscriber_read is left
-- alone: the subscriber's migration adds the type there together with the subscriber
-- (services/agent-runtime/src/subscriber-read-types.db.test.ts fails on a type nobody selects).

-- Locks: DROP POLICY / CREATE POLICY take an ACCESS EXCLUSIVE lock on event_log.event until this
-- migration commits; nothing else here touches it, so it is short, and lock_timeout bounds the
-- wait (on a timeout the transaction rolls back and the next migrate run retries the file).
-- event_log.event is append-only: no row is changed.
SET LOCAL lock_timeout = '5s';

-- computer_service_insert_types as last re-created (0316) with computer.restore_fell_back added.
DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;
CREATE POLICY computer_service_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO computer_service
  WITH CHECK (
    (type IN ('computer.state_changed', 'computer.control_changed', 'computer.settings_changed',
              'computer.action_executed', 'computer.action_refused', 'computer.deleted',
              'computer.package_offer_opened', 'computer.packages_reinstalled',
              'computer.packages_reinstall_failed', 'tool.outcome',
              'computer.keep_awake_check_due', 'computer.wake_fired',
              'computer.programs_restored', 'computer.keep_awake_auto_renewed',
              'shared_file.agent_folder_released', 'computer.restore_fell_back')
      AND trust = 'system' AND source = 'computer-runtime')
    OR (type LIKE 'shared_file.%' AND trust = 'untrusted' AND source LIKE 'agent:%')
  );
