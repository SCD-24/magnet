ALTER TABLE computer.vm
  ADD COLUMN IF NOT EXISTS fresh_root_next boolean NOT NULL DEFAULT false;
