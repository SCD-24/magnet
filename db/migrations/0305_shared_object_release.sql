CREATE TABLE IF NOT EXISTS computer.shared_object_release (
  user_id public.ulid NOT NULL,
  object_key text NOT NULL CHECK (char_length(object_key) BETWEEN 1 AND 512),
  released_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id, object_key),
  CONSTRAINT shared_object_release_key_own_prefix CHECK (
    (starts_with(object_key, 'shared/' || user_id || '/') OR starts_with(object_key, user_id || '/'))
    AND object_key !~ '(^|/)\.{1,2}(/|$)'
  )
);
CREATE INDEX IF NOT EXISTS shared_object_release_user_released_at
  ON computer.shared_object_release (user_id, released_at);

ALTER TABLE computer.shared_object_release OWNER TO computer_owner;
ALTER TABLE computer.shared_object_release ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.shared_object_release FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.shared_object_release;
CREATE POLICY tenant_isolation ON computer.shared_object_release
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON computer.shared_object_release
  TO platform_api_files, computer_service;
