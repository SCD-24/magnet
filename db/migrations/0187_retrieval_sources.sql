-- Owning component: memory-engine (schemas memory, history and runtime; additive, idempotent).
-- The sources feed the retrieval index (0186): triggers on memory items, turns and skills queue a
-- changed source for chunking and forget a deleted one in the transaction that deletes it.
-- CREATE TRIGGER takes a strong lock on each of the three source tables.
-- On a lock timeout or a deadlock error nothing has changed; run the migration again.
SET LOCAL lock_timeout = '5s';

-- Lock order: the per-user advisory lock (only the indexer takes it), then the source row (held
-- only by its writer), then the source's memory.index_queue row (a trigger touches it before any
-- chunk; the indexer takes it FOR UPDATE SKIP LOCKED), then memory.index_chunk. Never a chunk
-- before the queue row. So a source write never deadlocks with the indexer; it may wait for at
-- most one drain batch.

-- Both trigger functions are SECURITY DEFINER, owned by memory_owner: they read and write the
-- retrieval store whatever role and app.user_id the source write runs under (memory_owner_all,
-- 0186), so a trigger never changes whether a source write succeeds. TG_ARGV[0] is the source
-- name, TG_ARGV[1] the name of the column that is the source id; reading the id through to_jsonb
-- is how one function serves every source table.

-- index_enqueue (AFTER INSERT OR UPDATE) queues the written source once. A user without a
-- memory.index_state row is not indexed: the function then does one index lookup and nothing
-- else. A queued source is queued again from the start (attempts 0, no error). An UPDATE that
-- changes the id (a skill key) queues the old id too, for the same user: the indexer then finds
-- that source gone and removes its chunks.
CREATE OR REPLACE FUNCTION memory.index_enqueue() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, memory, public
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM memory.index_state s WHERE s.user_id = NEW.user_id) THEN
    RETURN NULL;
  END IF;
  INSERT INTO memory.index_queue (user_id, source, source_id)
  VALUES (NEW.user_id, TG_ARGV[0], to_jsonb(NEW) ->> TG_ARGV[1])
  ON CONFLICT (user_id, source, source_id)
  DO UPDATE SET queued_at = now(), attempts = 0, last_error = NULL;
  IF TG_OP = 'UPDATE' AND to_jsonb(OLD) ->> TG_ARGV[1] <> to_jsonb(NEW) ->> TG_ARGV[1] THEN
    INSERT INTO memory.index_queue (user_id, source, source_id)
    VALUES (NEW.user_id, TG_ARGV[0], to_jsonb(OLD) ->> TG_ARGV[1])
    ON CONFLICT (user_id, source, source_id)
    DO UPDATE SET queued_at = now(), attempts = 0, last_error = NULL;
  END IF;
  RETURN NULL;
END
$$;
ALTER FUNCTION memory.index_enqueue() OWNER TO memory_owner;
REVOKE ALL ON FUNCTION memory.index_enqueue() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION memory.index_enqueue() TO memory_owner;

-- index_forget (AFTER DELETE, where NEW is null, so it reads OLD) is exactly two statements, in
-- this order, so that deleted content never survives. First, for an indexed user, it queues the
-- deleted source: a tombstone the deleting transaction holds until it commits, so a concurrent
-- backfill or sweep that queues the same source waits for it, and after the commit the indexer
-- finds the source gone and removes any chunk written meanwhile. Then it deletes the source's
-- chunks. It has no other statement and no exception handler.
CREATE OR REPLACE FUNCTION memory.index_forget() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, memory, public
AS $$
BEGIN
  INSERT INTO memory.index_queue (user_id, source, source_id)
  SELECT OLD.user_id, TG_ARGV[0], to_jsonb(OLD) ->> TG_ARGV[1]
  WHERE EXISTS (SELECT 1 FROM memory.index_state s WHERE s.user_id = OLD.user_id)
  ON CONFLICT (user_id, source, source_id)
  DO UPDATE SET queued_at = now(), attempts = 0, last_error = NULL;
  DELETE FROM memory.index_chunk c
  WHERE c.user_id = OLD.user_id AND c.source = TG_ARGV[0]
    AND c.source_id = to_jsonb(OLD) ->> TG_ARGV[1];
  RETURN NULL;
END
$$;
ALTER FUNCTION memory.index_forget() OWNER TO memory_owner;
REVOKE ALL ON FUNCTION memory.index_forget() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION memory.index_forget() TO memory_owner;

-- Memory items and skills are edited, so they queue on INSERT and UPDATE. Turns are never
-- updated, so they queue on INSERT only.
DROP TRIGGER IF EXISTS index_enqueue ON memory.memory_item;
CREATE TRIGGER index_enqueue
  AFTER INSERT OR UPDATE ON memory.memory_item
  FOR EACH ROW EXECUTE FUNCTION memory.index_enqueue('memory', 'id');
DROP TRIGGER IF EXISTS index_forget ON memory.memory_item;
CREATE TRIGGER index_forget
  AFTER DELETE ON memory.memory_item
  FOR EACH ROW EXECUTE FUNCTION memory.index_forget('memory', 'id');

DROP TRIGGER IF EXISTS index_enqueue ON history.interaction_turn;
CREATE TRIGGER index_enqueue
  AFTER INSERT ON history.interaction_turn
  FOR EACH ROW EXECUTE FUNCTION memory.index_enqueue('turn', 'id');
DROP TRIGGER IF EXISTS index_forget ON history.interaction_turn;
CREATE TRIGGER index_forget
  AFTER DELETE ON history.interaction_turn
  FOR EACH ROW EXECUTE FUNCTION memory.index_forget('turn', 'id');

DROP TRIGGER IF EXISTS index_enqueue ON runtime.user_skills;
CREATE TRIGGER index_enqueue
  AFTER INSERT OR UPDATE ON runtime.user_skills
  FOR EACH ROW EXECUTE FUNCTION memory.index_enqueue('skill', 'key');
DROP TRIGGER IF EXISTS index_forget ON runtime.user_skills;
CREATE TRIGGER index_forget
  AFTER DELETE ON runtime.user_skills
  FOR EACH ROW EXECUTE FUNCTION memory.index_forget('skill', 'key');

-- The Memory & Context Engine chunks skills, so its reader role reads them. It already reads
-- turns and memory items (0012).
GRANT USAGE ON SCHEMA runtime TO memory_engine_reader;
GRANT SELECT ON runtime.user_skills TO memory_engine_reader;

-- retrieval_task_scope answers who asks: the agent that owns the caller's task and whether that
-- task is a sub-agent's. It returns no row when the task is not the caller's (app.user_id). It
-- does not say which skills that caller may search: a skill search is limited by the request's
-- only_refs.
CREATE OR REPLACE FUNCTION runtime.retrieval_task_scope(p_task_id public.ulid)
RETURNS TABLE (agent_id public.ulid, sub_agent boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, runtime, public
AS $$
  SELECT t.owner_agent_id,
         EXISTS (SELECT 1 FROM runtime.sub_agent s WHERE s.child_task_id = t.id)
  FROM runtime.task t
  WHERE t.id = p_task_id AND t.user_id = current_setting('app.user_id', true)
$$;
ALTER FUNCTION runtime.retrieval_task_scope(public.ulid) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.retrieval_task_scope(public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.retrieval_task_scope(public.ulid)
  TO runtime_owner, memory_engine_reader;
