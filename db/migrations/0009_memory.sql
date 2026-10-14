-- Owning component: memory-store (schema memory).
-- The ANN index on embedding is deferred: the vector column is unsized for now.
CREATE TABLE IF NOT EXISTS memory.memory_item (
  id public.ulid PRIMARY KEY,
  scope text NOT NULL CHECK (scope IN ('private', 'team', 'profile')),
  agent_id public.ulid,
  source text,
  trust text NOT NULL CHECK (trust IN ('trusted', 'untrusted')),
  embedding vector,
  content text,
  user_id public.ulid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('profile', 'preference', 'fact', 'goal', 'experience', 'project')),
  confidence real NOT NULL,
  updated_at timestamptz NOT NULL
);
ALTER TABLE memory.memory_item OWNER TO memory_owner;
ALTER TABLE memory.memory_item ENABLE ROW LEVEL SECURITY;
ALTER TABLE memory.memory_item FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON memory.memory_item
  USING (user_id = current_setting('app.user_id', true));
