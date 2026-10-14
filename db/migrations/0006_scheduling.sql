-- Owning component: operational-store (schema scheduling).
CREATE TABLE IF NOT EXISTS scheduling."trigger" (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  definition_version int NOT NULL,
  kind text NOT NULL CHECK (kind IN ('schedule', 'event', 'proactive')),
  spec jsonb NOT NULL,
  goal text,
  next_fire_at timestamptz
);
ALTER TABLE scheduling."trigger" OWNER TO scheduling_owner;
ALTER TABLE scheduling."trigger" ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduling."trigger" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON scheduling."trigger"
  USING (user_id = current_setting('app.user_id', true));
