-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- The generation of the claim that holds an execution row: every successful claim (a fresh
-- insert or the takeover of a released row) writes a new id, and finish and release only touch
-- a started row whose claim_id is their own. A stale release retried after a lost reply then
-- cannot flip a later claim of the same decision. Rows from before this column have no id and
-- can no longer be finished or released.
ALTER TABLE computer.action_execution ADD COLUMN IF NOT EXISTS claim_id text;
