SET LOCAL lock_timeout = '5s';

ALTER TABLE computer.shared_object_release
  ADD COLUMN IF NOT EXISTS delete_attempted_at timestamptz;
