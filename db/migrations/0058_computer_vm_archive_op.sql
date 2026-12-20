ALTER TABLE computer.vm DROP CONSTRAINT IF EXISTS vm_pending_op_check;
ALTER TABLE computer.vm ADD CONSTRAINT vm_pending_op_check
  CHECK (pending_op IN ('start', 'reset', 'wake', 'pause', 'hibernate', 'archive'));
