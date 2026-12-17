-- Owning component: operational-store (history turn provenance; additive, idempotent).
-- history.interaction_turn.taint_complete says whether the labels in `taint` were computed with
-- every taint source. The worker adds the labels of read turns, pins, connector reads and VM
-- output only while the Guard's gate is in enforce (a mode it cannot read counts as enforce); under
-- off and shadow they are left out, so an empty or short `taint` there does not mean "clean".
--   true  = EVERY input of the labels was complete: the gate was in enforce at every label decision
--           of the step, every context turn read had taint_complete = true, the waking turn's labels
--           were known complete (a human message), and no stored-turn memory hit or restored or
--           resumed round of unknown completeness fed the step. Only then does `taint` hold every source.
--   false = at least one input was not known complete: `taint` may be missing labels.
--   NULL  = written before this column existed: never known to be complete.
-- A reader that needs the full picture (the ADR 0004 summary union) must treat every row with
-- taint_complete IS NOT TRUE as carrying `web`. No default, so a writer that forgets the column
-- leaves NULL, which fails safe. The writers keep their table-level grants (0012, 0051, 0088), which
-- cover new columns; RLS is unchanged.
ALTER TABLE history.interaction_turn
  ADD COLUMN IF NOT EXISTS taint_complete boolean;
