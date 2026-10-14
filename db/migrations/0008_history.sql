-- Owning component: operational-store (schema history).
CREATE TABLE IF NOT EXISTS history.interaction_turn (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  thread_id public.ulid NOT NULL,
  agent_id public.ulid,
  role text NOT NULL CHECK (role IN ('user', 'agent')),
  content text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE history.interaction_turn OWNER TO history_owner;
ALTER TABLE history.interaction_turn ENABLE ROW LEVEL SECURITY;
ALTER TABLE history.interaction_turn FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON history.interaction_turn
  USING (user_id = current_setting('app.user_id', true));
