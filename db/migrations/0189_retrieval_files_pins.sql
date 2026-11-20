-- Owning component: memory-engine (schemas memory and computer; additive, idempotent).
-- Shared files feed the retrieval index (0186): triggers on computer.shared_file queue a written
-- or moved file for chunking and forget a deleted one in the transaction that deletes it. The
-- Memory & Context Engine reads file rows, agent computer settings and a task's attachments, and
-- keeps each agent's pinned knowledge in memory.agent_pin.
-- On a lock timeout or a deadlock error nothing has changed; run the migration again.
SET LOCAL lock_timeout = '5s';

-- The lock order of 0187 holds: the indexer's per-user advisory lock, then the source row, then
-- the source's memory.index_queue row, then memory.index_chunk. These triggers take no advisory
-- lock and touch only index rows, through the SECURITY DEFINER functions of 0187, so they never
-- change whether a file write succeeds. A file's source id is its row id. A move is an UPDATE of
-- path: the file is queued again and the indexer scopes it again from its new path. A delete
-- leaves one queue row (a tombstone, only for an indexed user) and no chunk of the file; the
-- indexer later finds the file gone and removes the queue row. The 0059 triggers shared_file_stamp
-- and shared_file_tombstones are unchanged.
DROP TRIGGER IF EXISTS index_enqueue ON computer.shared_file;
CREATE TRIGGER index_enqueue
  AFTER INSERT OR UPDATE OF path, sha256 ON computer.shared_file
  FOR EACH ROW EXECUTE FUNCTION memory.index_enqueue('file', 'id');
DROP TRIGGER IF EXISTS index_forget ON computer.shared_file;
CREATE TRIGGER index_forget
  AFTER DELETE ON computer.shared_file
  FOR EACH ROW EXECUTE FUNCTION memory.index_forget('file', 'id');

-- The sha256 of the bytes a `file` chunk was cut from; NULL for every other source.
ALTER TABLE memory.index_chunk
  ADD COLUMN IF NOT EXISTS file_sha256 text CHECK (file_sha256 ~ '^[0-9a-f]{64}$');

-- The Memory & Context Engine reads file rows and agent computer settings to scope `file` chunks,
-- and a task's attachments to decide which uploads a task may search. It writes nothing in schema
-- computer.
GRANT USAGE ON SCHEMA computer TO memory_engine_reader;
GRANT SELECT ON computer.shared_file, computer.agent_settings TO memory_engine_reader;
GRANT EXECUTE ON FUNCTION computer.task_source_attachments(text, text) TO memory_engine_reader;

-- Pinned knowledge: a snapshot of a text an agent always has in view, stored whole. source_path
-- and source_sha256 name the shared file it was taken from, if any. trusted is false unless the
-- user marks it. The per-agent caps (5 pins, 48,000 characters together) are enforced by the
-- Memory & Context Engine under a lock, not by a constraint.
CREATE TABLE IF NOT EXISTS memory.agent_pin (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  source_path text CHECK (char_length(source_path) <= 1024),
  source_sha256 text,
  content text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 24000),
  chars integer NOT NULL,
  trusted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  refreshed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS agent_pin_user_agent_created_idx
  ON memory.agent_pin (user_id, agent_id, created_at);

ALTER TABLE memory.agent_pin OWNER TO memory_owner;
ALTER TABLE memory.agent_pin ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory.agent_pin FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON memory.agent_pin;
CREATE POLICY tenant_isolation ON memory.agent_pin
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT SELECT ON memory.agent_pin TO memory_engine_reader;
GRANT SELECT, INSERT, UPDATE, DELETE ON memory.agent_pin TO memory_engine_writer;

-- list_index_users (SECURITY DEFINER, owned by memory_owner) enumerates across tenants the users
-- with index work to do, as in 0186. A user is also listed for the first hour after their state
-- row is created, so the first-hour orphan sweep reaches them.
CREATE OR REPLACE FUNCTION memory.list_index_users(p_limit integer)
RETURNS TABLE (user_id public.ulid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, memory, public
AS $$
  SELECT u.user_id
  FROM (
    SELECT q.user_id FROM memory.index_queue q WHERE q.attempts < 5
    UNION
    SELECT s.user_id
    FROM memory.index_state s
    WHERE s.backfill = '{}'::jsonb
       OR jsonb_path_exists(s.backfill, '$.* ? (@ != "done")')
       OR s.swept_at IS NULL
       OR s.swept_at < now() - interval '1 hour'
       OR s.enabled_at > now() - interval '1 hour'
  ) u
  ORDER BY u.user_id
  LIMIT GREATEST(p_limit, 1)
$$;
ALTER FUNCTION memory.list_index_users(integer) OWNER TO memory_owner;
REVOKE ALL ON FUNCTION memory.list_index_users(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION memory.list_index_users(integer) TO memory_owner, memory_engine_writer;
