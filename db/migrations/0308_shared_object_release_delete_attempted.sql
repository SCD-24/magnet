-- Owning component: computer-runtime (additive, idempotent). Refs #1430, Refs #1450.
-- The retention sweep deletes an object while it holds the user's lock, but it cannot always tell
-- whether the store carried the DELETE out: a timeout, a reset connection, a 5xx or a 408/429 leave
-- the object possibly gone, and the request may still be carried out after the lock is free.
-- delete_attempted_at marks a release row whose delete had such an unclear result. While it is set,
-- a VM commit of that key answers "object missing" without asking the store, so no file row can
-- point at an object a late DELETE may remove. A later sweep run that gets a clear answer from the
-- store deletes the row, and the mark with it.
-- Locks: ADD COLUMN of a nullable column without a default is a catalog-only change, taken for a
-- moment under ACCESS EXCLUSIVE; lock_timeout bounds the wait (on a timeout the transaction rolls
-- back and the next migrate run retries the file).
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

ALTER TABLE computer.shared_object_release
  ADD COLUMN IF NOT EXISTS delete_attempted_at timestamptz;
