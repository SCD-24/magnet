-- Owning component: memory-engine (schema brain; additive, idempotent).
-- threshold holds one tunable serving threshold per (user, name) inside a floor/ceiling band;
-- threshold_change is its append-only change log; lesson_link ties a fix's member lessons into a
-- roll-up per (user, fix, error_class). Also adds the tuning cursor, the lesson roll-up marks and
-- the analogy mark on the served log. Every table carries user_id under forced RLS (as 0115).
CREATE TABLE IF NOT EXISTS brain.threshold (
  user_id public.ulid NOT NULL,
  name text NOT NULL,
  value double precision NOT NULL,
  floor double precision NOT NULL,
  ceiling double precision NOT NULL,
  locked boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  reason text NOT NULL DEFAULT '',
  PRIMARY KEY (user_id, name),
  CHECK (floor <= value AND value <= ceiling)
);

CREATE TABLE IF NOT EXISTS brain.threshold_change (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  name text NOT NULL,
  old_value double precision NOT NULL,
  new_value double precision NOT NULL,
  reason text NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL CHECK (kind IN ('tuned', 'locked', 'unlocked'))
);
CREATE INDEX IF NOT EXISTS threshold_change_user_at_idx ON brain.threshold_change (user_id, at DESC);

CREATE TABLE IF NOT EXISTS brain.lesson_link (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  fix jsonb NOT NULL,
  error_class text NOT NULL,
  member_lessons text[] NOT NULL,
  excluded_programs text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT lesson_link_identity UNIQUE NULLS NOT DISTINCT (user_id, fix, error_class)
);

ALTER TABLE brain.threshold OWNER TO memory_owner;
ALTER TABLE brain.threshold_change OWNER TO memory_owner;
ALTER TABLE brain.lesson_link OWNER TO memory_owner;

ALTER TABLE brain.threshold ENABLE ROW LEVEL SECURITY;
ALTER TABLE brain.threshold FORCE ROW LEVEL SECURITY;
ALTER TABLE brain.threshold_change ENABLE ROW LEVEL SECURITY;
ALTER TABLE brain.threshold_change FORCE ROW LEVEL SECURITY;
ALTER TABLE brain.lesson_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE brain.lesson_link FORCE ROW LEVEL SECURITY;

-- Explicit WITH CHECK (as in 0115) so a write can never carry another tenant's user_id.
DROP POLICY IF EXISTS tenant_isolation ON brain.threshold;
CREATE POLICY tenant_isolation ON brain.threshold
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
DROP POLICY IF EXISTS tenant_isolation ON brain.threshold_change;
CREATE POLICY tenant_isolation ON brain.threshold_change
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));
DROP POLICY IF EXISTS tenant_isolation ON brain.lesson_link;
CREATE POLICY tenant_isolation ON brain.lesson_link
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON brain.threshold TO brain_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON brain.threshold_change TO brain_writer;
GRANT SELECT, INSERT, UPDATE, DELETE ON brain.lesson_link TO brain_writer;

ALTER TABLE brain.job_state ADD COLUMN IF NOT EXISTS last_tuned_at timestamptz;
ALTER TABLE brain.lesson
  ADD COLUMN IF NOT EXISTS rollup boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS excluded_keys text[] NOT NULL DEFAULT '{}';
ALTER TABLE brain.served ADD COLUMN IF NOT EXISTS analogy boolean NOT NULL DEFAULT false;
