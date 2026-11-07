-- Owning component: memory-engine (schema brain; additive, idempotent).
-- A pause row holds a tool or program group the user paused: while paused is true the learner skips
-- the group's new evidence, so archived lessons are not revived. A resume keeps the row with paused
-- false and learn_from set to the resume time, so the learner never takes in outcomes from the
-- paused period. learn_from is NULL while paused. One row per (user, kind, name); names only.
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

-- Explicit WITH CHECK (as in 0115) so a write can never carry another tenant's user_id.
DROP POLICY IF EXISTS tenant_isolation ON brain.paused_group;
CREATE POLICY tenant_isolation ON brain.paused_group
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON brain.paused_group TO brain_writer;
