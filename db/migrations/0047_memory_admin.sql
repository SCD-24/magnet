ALTER TABLE memory.memory_item
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE memory.memory_item
  ADD COLUMN IF NOT EXISTS version int NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS memory_item_user_agent_updated_idx
  ON memory.memory_item (user_id, agent_id, updated_at DESC);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'memory_engine_writer') THEN
    CREATE ROLE memory_engine_writer NOLOGIN;
  END IF;
  -- Same as 0012: keep SET (tests SET ROLE into it) but drop INHERIT for the migrator.
  IF pg_has_role(current_user, 'memory_engine_writer', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT memory_engine_writer TO %I WITH INHERIT FALSE, SET TRUE', current_user);
  END IF;
END
$$;

GRANT USAGE ON SCHEMA memory TO memory_engine_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON memory.memory_item TO memory_engine_writer;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_memory_engine') THEN
    GRANT memory_engine_writer TO magnet_memory_engine;
  END IF;
END
$$;

DROP POLICY IF EXISTS tenant_isolation ON memory.memory_item;
CREATE POLICY tenant_isolation ON memory.memory_item
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
