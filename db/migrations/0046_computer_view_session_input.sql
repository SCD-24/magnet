ALTER TABLE computer.view_session
  ADD COLUMN IF NOT EXISTS holds_input boolean NOT NULL DEFAULT false;
