-- Owning component: operational-store (shared folder change feed; additive, idempotent).
-- computer.shared_file.change_seq orders the feed by commit: a BEFORE trigger takes the per-user
-- advisory lock 'shared_file_quota:<user>' (the key every writer already uses) and then draws the
-- next value of one sequence. The lock is held to commit, so for one user the sequence order is the
-- commit order, whatever role or service writes the row.
-- computer.shared_file_tombstone records the last deleted row at each path (one per path) and the
-- old path of a move, so a deletion reaches the feed. Writing a path again (insert or move onto it)
-- continues past the tombstone's version and removes the tombstone, so a version is never reused at
-- a path and a writer holding the deleted file's version gets a conflict, not the new file.
-- Both triggers run as the invoking role, so the file roles get rights on the tombstone table and
-- the sequence. Tombstones are never pruned.
CREATE SEQUENCE IF NOT EXISTS computer.shared_file_change_seq;
ALTER SEQUENCE computer.shared_file_change_seq OWNER TO computer_owner;

-- Backfill in (updated_at, id) order so the historic order is kept. computer.shared_file has FORCE
-- ROW LEVEL SECURITY, so as in 0054 FORCE is lifted only for this UPDATE (the migrator has no
-- app.user_id and would see no rows) and restored in this same transaction.
ALTER TABLE computer.shared_file ADD COLUMN IF NOT EXISTS change_seq bigint;
ALTER TABLE computer.shared_file NO FORCE ROW LEVEL SECURITY;
UPDATE computer.shared_file f SET change_seq = o.seq
  FROM (
    SELECT id,
           (SELECT COALESCE(max(change_seq), 0) FROM computer.shared_file)
             + row_number() OVER (ORDER BY updated_at, id) AS seq
    FROM computer.shared_file WHERE change_seq IS NULL
  ) o
  WHERE f.id = o.id;
SELECT setval('computer.shared_file_change_seq',
              GREATEST(m, (SELECT last_value FROM computer.shared_file_change_seq)))
  FROM (SELECT max(change_seq) AS m FROM computer.shared_file) x
  WHERE m IS NOT NULL;
ALTER TABLE computer.shared_file FORCE ROW LEVEL SECURITY;
ALTER TABLE computer.shared_file ALTER COLUMN change_seq SET NOT NULL;
CREATE INDEX IF NOT EXISTS shared_file_user_change_seq
  ON computer.shared_file (user_id, change_seq);

CREATE TABLE IF NOT EXISTS computer.shared_file_tombstone (
  user_id public.ulid NOT NULL,
  path text NOT NULL CHECK (octet_length(path) BETWEEN 1 AND 1024),
  version int NOT NULL,
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  deleted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  change_seq bigint NOT NULL,
  PRIMARY KEY (user_id, path)
);
CREATE INDEX IF NOT EXISTS shared_file_tombstone_user_change_seq
  ON computer.shared_file_tombstone (user_id, change_seq);

ALTER TABLE computer.shared_file_tombstone OWNER TO computer_owner;
ALTER TABLE computer.shared_file_tombstone ENABLE ROW LEVEL SECURITY;
ALTER TABLE computer.shared_file_tombstone FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON computer.shared_file_tombstone;
CREATE POLICY tenant_isolation ON computer.shared_file_tombstone
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON computer.shared_file_tombstone
  TO platform_api_files, computer_service;
GRANT USAGE, UPDATE ON SEQUENCE computer.shared_file_change_seq
  TO platform_api_files, computer_service;

CREATE OR REPLACE FUNCTION computer.shared_file_stamp() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  deleted_version int;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('shared_file_quota:' || NEW.user_id, 0));
  NEW.change_seq := nextval('computer.shared_file_change_seq');
  IF TG_OP = 'INSERT' OR OLD.path <> NEW.path THEN
    SELECT version INTO deleted_version FROM computer.shared_file_tombstone
      WHERE user_id = NEW.user_id AND path = NEW.path;
    IF FOUND THEN
      NEW.version := GREATEST(NEW.version, deleted_version + 1);
    END IF;
  END IF;
  RETURN NEW;
END
$$;
ALTER FUNCTION computer.shared_file_stamp() OWNER TO computer_owner;
DROP TRIGGER IF EXISTS shared_file_stamp ON computer.shared_file;
CREATE TRIGGER shared_file_stamp
  BEFORE INSERT OR UPDATE ON computer.shared_file
  FOR EACH ROW EXECUTE FUNCTION computer.shared_file_stamp();

CREATE OR REPLACE FUNCTION computer.shared_file_tombstones() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND OLD.path <> NEW.path) THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('shared_file_quota:' || OLD.user_id, 0));
    INSERT INTO computer.shared_file_tombstone (user_id, path, version, sha256, change_seq)
      VALUES (OLD.user_id, OLD.path, OLD.version, OLD.sha256,
              nextval('computer.shared_file_change_seq'))
      ON CONFLICT (user_id, path) DO UPDATE
        SET version = EXCLUDED.version, sha256 = EXCLUDED.sha256,
            deleted_at = clock_timestamp(), change_seq = EXCLUDED.change_seq;
  END IF;
  IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND OLD.path <> NEW.path) THEN
    DELETE FROM computer.shared_file_tombstone
      WHERE user_id = NEW.user_id AND path = NEW.path;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END
$$;
ALTER FUNCTION computer.shared_file_tombstones() OWNER TO computer_owner;
DROP TRIGGER IF EXISTS shared_file_tombstones ON computer.shared_file;
CREATE TRIGGER shared_file_tombstones
  AFTER INSERT OR UPDATE OF path OR DELETE ON computer.shared_file
  FOR EACH ROW EXECUTE FUNCTION computer.shared_file_tombstones();
