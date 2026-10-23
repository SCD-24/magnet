-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- Archiving and retiring a VM move its snapshot and workspace volume to cold storage under a
-- claim, so pending_op (0057) may also name 'archive'.
ALTER TABLE computer.vm DROP CONSTRAINT IF EXISTS vm_pending_op_check;
ALTER TABLE computer.vm ADD CONSTRAINT vm_pending_op_check
  CHECK (pending_op IN ('start', 'reset', 'wake', 'pause', 'hibernate', 'archive'));
