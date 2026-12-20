ALTER TABLE computer.vm
  ADD COLUMN IF NOT EXISTS image_digest text;
