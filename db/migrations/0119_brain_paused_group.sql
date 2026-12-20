CREATE TABLE IF NOT EXISTS brain.paused_group (
  user_id public.ulid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('tool', 'program')),
  name text NOT NULL,
  paused boolean NOT NULL DEFAULT true,
  paused_at timestamptz NOT NULL DEFAULT now(),
  learn_from timestamptz,
  PRIMARY KEY (user_id, kind, name)
);

ALTER TABLE brain.paused_group OWNER TO memory_owner;
ALTER TABLE brain.paused_group ENABLE ROW LEVEL SECURITY;
ALTER TABLE brain.paused_group FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON brain.paused_group;
CREATE POLICY tenant_isolation ON brain.paused_group
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON brain.paused_group TO brain_writer;
