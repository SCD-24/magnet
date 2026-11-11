-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- Whether the next cold boot of the VM must use a fresh system disk instead of keeping the one it
-- has. Set by a Reset request and by any failure but a lost VMM (a disk that may have caused the
-- failure is not trusted); cleared once a cold boot settles RUNNING. A failed boot leaves it set.
ALTER TABLE computer.vm
  ADD COLUMN IF NOT EXISTS fresh_root_next boolean NOT NULL DEFAULT false;
