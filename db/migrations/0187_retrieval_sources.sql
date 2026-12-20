SET LOCAL lock_timeout = '5s';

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

GRANT USAGE ON SCHEMA runtime TO memory_engine_reader;
GRANT SELECT ON runtime.user_skills TO memory_engine_reader;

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
