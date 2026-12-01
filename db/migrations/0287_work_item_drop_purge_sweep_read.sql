-- Owning component: operational-store (policy cleanup; forward-only, idempotent).
-- 0285 was edited before it merged: its first version created the policy purge_sweep_read, which
-- admitted every work item of every tenant to any runtime_owner statement while a setting was on.
-- The merged 0285 creates done_sweep_read instead (done items older than 30 days only) and never
-- drops the first name. A database that ran the first version would keep the wider policy, and an
-- edited migration does not run again there. This drops it. Where it was never created, nothing
-- happens. Nothing else changes: done_sweep_read stays as 0285 made it.
SET LOCAL lock_timeout = '5s';

DROP POLICY IF EXISTS purge_sweep_read ON runtime.work_item;
