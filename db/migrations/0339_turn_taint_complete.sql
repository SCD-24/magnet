-- Owning component: operational-store (history turn provenance; additive, idempotent).
-- history.interaction_turn.taint_complete says whether the labels in `taint` were computed with
-- every taint source. The worker adds the labels of read turns, pins, connector reads and VM
-- output only while the Guard's gate is in enforce (a mode it cannot read counts as enforce); under
-- off and shadow they are left out, so an empty or short `taint` there does not mean "clean".
--   true  = computed in enforce: `taint` holds every source.
--   false = computed under off or shadow: `taint` may be missing labels.
--   NULL  = written before this column existed: never known to be complete.
-- A reader that needs the full picture (the ADR 0004 summary union) must treat every row with
-- taint_complete IS NOT TRUE as carrying `web`. No default, so a writer that forgets the column
-- leaves NULL, which fails safe. The writers keep their table-level grants (0012, 0051, 0088), which
-- cover new columns; RLS is unchanged.
ALTER TABLE history.interaction_turn
  ADD COLUMN IF NOT EXISTS taint_complete boolean;
