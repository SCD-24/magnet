CREATE TABLE IF NOT EXISTS memory.index_chunk (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  source text NOT NULL CHECK (source IN ('memory', 'turn', 'skill', 'file')),
  source_id text NOT NULL,
  chunk_no integer NOT NULL,
  agent_id public.ulid,
  scope text NOT NULL CHECK (
    scope IN (
      'private', 'team', 'profile', 'thread', 'all_agents', 'agent_folder', 'shared', 'upload'
    )
  ),
  thread_id public.ulid,
  title text NOT NULL DEFAULT '' CHECK (char_length(title) <= 300),
  content text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 4000),
  content_tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', title || ' ' || content)) STORED,
  trust text NOT NULL CHECK (trust IN ('trusted', 'untrusted')),
  taint text[] NOT NULL DEFAULT '{}',
  source_version text NOT NULL,
  source_at timestamptz NOT NULL,
  embedding vector,
  embedding_model text,
  source_path text CHECK (char_length(source_path) <= 1024),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT index_chunk_source_chunk_key UNIQUE (user_id, source, source_id, chunk_no)
);
CREATE INDEX IF NOT EXISTS index_chunk_content_tsv_idx
  ON memory.index_chunk USING gin (content_tsv);
CREATE INDEX IF NOT EXISTS index_chunk_user_source_at_idx
  ON memory.index_chunk (user_id, source, source_at DESC);
CREATE INDEX IF NOT EXISTS index_chunk_user_embedding_model_idx
  ON memory.index_chunk (user_id, embedding_model);

CREATE TABLE IF NOT EXISTS memory.index_queue (
  user_id public.ulid NOT NULL,
  source text NOT NULL,
  source_id text NOT NULL,
  queued_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  PRIMARY KEY (user_id, source, source_id)
);

CREATE TABLE IF NOT EXISTS memory.index_state (
  user_id public.ulid PRIMARY KEY,
  enabled_at timestamptz NOT NULL DEFAULT now(),
  backfill jsonb NOT NULL DEFAULT '{}'::jsonb,
  embedding_model text,
  swept_at timestamptz
);

CREATE TABLE IF NOT EXISTS memory.retrieval_setting (
  user_id public.ulid PRIMARY KEY,
  embeddings text NOT NULL DEFAULT 'off' CHECK (embeddings IN ('default', 'off', 'custom')),
  provider text,
  model text,
  version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE memory.index_chunk OWNER TO memory_owner;
ALTER TABLE memory.index_queue OWNER TO memory_owner;
ALTER TABLE memory.index_state OWNER TO memory_owner;
ALTER TABLE memory.retrieval_setting OWNER TO memory_owner;

ALTER TABLE memory.index_chunk ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory.index_chunk FORCE ROW LEVEL SECURITY;
ALTER TABLE memory.index_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory.index_queue FORCE ROW LEVEL SECURITY;
ALTER TABLE memory.index_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory.index_state FORCE ROW LEVEL SECURITY;
ALTER TABLE memory.retrieval_setting ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory.retrieval_setting FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON memory.index_chunk;
CREATE POLICY tenant_isolation ON memory.index_chunk
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
DROP POLICY IF EXISTS tenant_isolation ON memory.index_queue;
CREATE POLICY tenant_isolation ON memory.index_queue
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
DROP POLICY IF EXISTS tenant_isolation ON memory.index_state;
CREATE POLICY tenant_isolation ON memory.index_state
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
DROP POLICY IF EXISTS tenant_isolation ON memory.retrieval_setting;
CREATE POLICY tenant_isolation ON memory.retrieval_setting
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

DROP POLICY IF EXISTS memory_owner_all ON memory.index_chunk;
CREATE POLICY memory_owner_all ON memory.index_chunk
  FOR ALL TO memory_owner
  USING (current_user = 'memory_owner')
  WITH CHECK (current_user = 'memory_owner');
DROP POLICY IF EXISTS memory_owner_all ON memory.index_queue;
CREATE POLICY memory_owner_all ON memory.index_queue
  FOR ALL TO memory_owner
  USING (current_user = 'memory_owner')
  WITH CHECK (current_user = 'memory_owner');
DROP POLICY IF EXISTS memory_owner_all ON memory.index_state;
CREATE POLICY memory_owner_all ON memory.index_state
  FOR ALL TO memory_owner
  USING (current_user = 'memory_owner')
  WITH CHECK (current_user = 'memory_owner');
DROP POLICY IF EXISTS memory_owner_all ON memory.retrieval_setting;
CREATE POLICY memory_owner_all ON memory.retrieval_setting
  FOR ALL TO memory_owner
  USING (current_user = 'memory_owner')
  WITH CHECK (current_user = 'memory_owner');

GRANT SELECT ON
  memory.index_chunk, memory.index_queue, memory.index_state, memory.retrieval_setting
  TO memory_engine_reader;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  memory.index_chunk, memory.index_queue, memory.index_state, memory.retrieval_setting
  TO memory_engine_writer;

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
  ) u
  ORDER BY u.user_id
  LIMIT GREATEST(p_limit, 1)
$$;
ALTER FUNCTION memory.list_index_users(integer) OWNER TO memory_owner;
REVOKE ALL ON FUNCTION memory.list_index_users(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION memory.list_index_users(integer) TO memory_owner, memory_engine_writer;
