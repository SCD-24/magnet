-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- Deleting an agent's own (isolated) VM: the runtime claims the row under pending_op 'delete'
-- (0057, 0058) while the driver tears the VM down, then deletes the row and appends one
-- computer.deleted event. Only computer_service may delete computer.vm and
-- computer.agent_settings; every other role keeps its existing grants.
ALTER TABLE computer.vm DROP CONSTRAINT IF EXISTS vm_pending_op_check;
ALTER TABLE computer.vm ADD CONSTRAINT vm_pending_op_check
  CHECK (pending_op IN ('start', 'reset', 'wake', 'pause', 'hibernate', 'archive', 'delete'));

GRANT DELETE ON computer.vm TO computer_service;
GRANT DELETE ON computer.agent_settings TO computer_service;

-- computer_service may also append computer.deleted events (system, from computer-runtime).
-- Restrictive policies are ANDed, so this replaces 0043's single policy with one that keeps
-- every shape it had and adds the type.
DROP POLICY IF EXISTS computer_service_insert_types ON event_log.event;
CREATE POLICY computer_service_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO computer_service
  WITH CHECK (
    (type IN ('computer.state_changed', 'computer.control_changed', 'computer.settings_changed',
              'computer.action_executed', 'computer.action_refused', 'computer.deleted')
      AND trust = 'system' AND source = 'computer-runtime')
    OR (type LIKE 'shared_file.%' AND trust = 'untrusted' AND source LIKE 'agent:%')
  );
