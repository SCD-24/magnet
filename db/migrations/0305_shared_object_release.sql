-- Owning component: operational-store (shared-folder object releases; additive, idempotent).
-- Refs #1430 (steps 1 and 2 of the retention outline in the infosec comment 7438042962). This
-- migration is the table only; the writers that drop a reference (web delete or overwrite, the
-- files tool, VM sync remove and overwrite-commit) record a row, and nothing reads it yet.
--
-- computer.shared_object_release records that a user's shared-file row stopped referring to an
-- object: the row was deleted, or its object_key changed (overwrite, or a VM write at the same
-- path). The later retention sweep reads it to remove objects a recovery window after the last
-- release; today nothing removes a content-addressed object and VM sync never discards at all.
--
-- One row per (user_id, object_key): releasing the same key again (the same content written and
-- dropped twice) moves released_at forward with an upsert, so the window runs from the last
-- release. A row says "this key was released at released_at", never "this key is unreferenced":
-- the sweep must re-check computer.shared_file for the key under lock_user (the advisory lock
-- 'shared_file_quota:<user>' every shared-file writer takes) and keep that lock until
-- delete_object has returned, then delete the release row, and it deletes only keys under this
-- user's own prefix (the CHECK below makes a row for another tenant's key impossible, but the sweep
-- must not rely on that alone). The row is written by the writer that
-- drops the reference, in the same transaction and under the same lock.
-- released_at is the database clock, clock_timestamp(), never a value from a request.
CREATE TABLE IF NOT EXISTS computer.shared_object_release (
  user_id public.ulid NOT NULL,
  object_key text NOT NULL CHECK (char_length(object_key) BETWEEN 1 AND 512),
  released_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id, object_key),
  -- The key is under the row's own tenant: the three shapes the writers produce are
  -- '<user>/<ulid>' (platform-api upload), 'shared/<user>/<ulid>' (files tool) and
  -- 'shared/<user>/<agent>/<sha256>' (VM sync). RLS alone would let tenant A record B's key, and a
  -- sweep that re-checks shared_file under A's app.user_id would then see B's object as unreferenced.
  -- No dot segment, so a key cannot climb out of the prefix.
  CONSTRAINT shared_object_release_key_own_prefix CHECK (
    (starts_with(object_key, 'shared/' || user_id || '/') OR starts_with(object_key, user_id || '/'))
    AND object_key !~ '(^|/)\.{1,2}(/|$)'
  )
);
-- The sweep's per-tenant scan: the oldest releases of one user first.
CREATE INDEX IF NOT EXISTS shared_object_release_user_released_at
  ON computer.shared_object_release (user_id, released_at);

ALTER TABLE computer.shared_object_release OWNER TO computer_owner;
ALTER TABLE computer.shared_object_release ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.shared_object_release FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.shared_object_release;
CREATE POLICY tenant_isolation ON computer.shared_object_release
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

-- Same writers as computer.shared_file: platform-api (web delete or overwrite) and computer-runtime
-- (the files tool, VM sync and the sweep). Neither needs more than its own tenant's rows.
GRANT SELECT, INSERT, UPDATE, DELETE ON computer.shared_object_release
  TO platform_api_files, computer_service;
