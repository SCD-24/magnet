-- Owning component: operational-store (who switched a routine off; additive, idempotent).
-- Refs #544. An unattended run may resume a routine, but not one the user paused, so the store
-- must know who paused it. scheduling.routine.paused_by is `user` or `agent:<id>` for a routine
-- that is off, set by the routines store in the UPDATE (or INSERT) that switches it off and
-- cleared when it is switched on. NULL on a routine that is off means not known (a plan
-- follow-up function switched it off, 0205); the store treats it as paused by the user, so an
-- unattended run never resumes a routine whose pauser is unknown.
-- Backfill (fail closed): every routine that is off now was paused before the pauser was
-- recorded, so it is marked as paused by the user and stays resumable only by a user or an
-- attended run. The backfill touches only rows whose paused_by is still NULL, so a re-run
-- changes nothing. scheduling.routine has FORCE ROW LEVEL SECURITY, so as in 0050 and 0054 FORCE is
-- lifted only for this UPDATE (the migrator has no app.user_id and would see no rows) and restored
-- in this same transaction (one transaction per migration file). No RLS policy or new grant: the
-- column is covered by the table grants of 0029 and 0071.
ALTER TABLE scheduling.routine
  ADD COLUMN IF NOT EXISTS paused_by text
    CHECK (paused_by IS NULL OR paused_by = 'user'
           OR paused_by ~ '^agent:[0-9A-HJKMNP-TV-Z]{26}$');

ALTER TABLE scheduling.routine NO FORCE ROW LEVEL SECURITY;
UPDATE scheduling.routine SET paused_by = 'user' WHERE NOT enabled AND paused_by IS NULL;
ALTER TABLE scheduling.routine FORCE ROW LEVEL SECURITY;
