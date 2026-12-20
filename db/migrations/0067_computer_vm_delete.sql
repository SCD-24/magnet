ALTER TABLE computer.vm DROP CONSTRAINT IF EXISTS vm_pending_op_check;
ALTER TABLE computer.vm ADD CONSTRAINT vm_pending_op_check
  CHECK (pending_op IN ('start', 'reset', 'wake', 'pause', 'hibernate', 'archive', 'delete'));

GRANT DELETE ON computer.vm TO computer_service;
GRANT DELETE ON computer.agent_settings TO computer_service;

DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;
CREATE POLICY computer_service_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO computer_service
  WITH CHECK (
    (type IN ('computer.state_changed', 'computer.control_changed', 'computer.settings_changed',
              'computer.action_executed', 'computer.action_refused', 'computer.deleted')
      AND trust = 'system' AND source = 'computer-runtime')
    OR (type LIKE 'shared_file.%' AND trust = 'untrusted' AND source LIKE 'agent:%')
  );
