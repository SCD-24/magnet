ALTER TABLE scheduling.routine
  ADD COLUMN IF NOT EXISTS paused_by text
    CHECK (paused_by IS NULL OR paused_by = 'user'
           OR paused_by ~ '^agent:[0-9A-HJKMNP-TV-Z]{26}$');

ALTER TABLE scheduling.routine NO FORCE ROW LEVEL SECURITY;
UPDATE scheduling.routine SET paused_by = 'user' WHERE NOT enabled AND paused_by IS NULL;
ALTER TABLE scheduling.routine FORCE ROW LEVEL SECURITY;
