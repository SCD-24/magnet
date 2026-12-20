ALTER TABLE history.interaction_turn
  ADD COLUMN IF NOT EXISTS taint text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS origin jsonb NOT NULL DEFAULT '[]';
