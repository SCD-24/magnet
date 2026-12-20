ALTER TABLE history.interaction_turn
  ADD COLUMN IF NOT EXISTS taint_complete boolean;
