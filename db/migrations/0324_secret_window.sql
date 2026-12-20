ALTER TABLE runtime.user_secret
  ADD COLUMN IF NOT EXISTS ask_each_time boolean NOT NULL DEFAULT false;

CREATE UNIQUE INDEX IF NOT EXISTS user_secret_user_id_id_key
  ON runtime.user_secret (user_id, id);

CREATE TABLE IF NOT EXISTS runtime.secret_window (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  secret_id uuid NOT NULL,
  vm_id public.ulid NOT NULL,
  task_id public.ulid NOT NULL,
  exec_id text NOT NULL CHECK (char_length(exec_id) BETWEEN 1 AND 128),
  opened_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  closed_at timestamptz,
  CONSTRAINT secret_window_secret_fk FOREIGN KEY (user_id, secret_id)
    REFERENCES runtime.user_secret (user_id, id) ON DELETE CASCADE,
  CONSTRAINT secret_window_max_10_minutes
    CHECK (expires_at > opened_at AND expires_at <= opened_at + interval '10 minutes'),
  CONSTRAINT secret_window_closed_after_open CHECK (closed_at IS NULL OR closed_at >= opened_at)
);

CREATE OR REPLACE FUNCTION runtime.secret_window_close_only() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog
AS $fn$
BEGIN
  IF NEW.closed_at IS NOT DISTINCT FROM OLD.closed_at THEN
    RETURN NEW;
  END IF;
  IF OLD.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'secret_window % is closed; closed_at cannot change', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'secret_window_close_is_final';
  END IF;
  IF NEW.closed_at IS NULL OR NEW.closed_at > pg_catalog.now() OR NEW.closed_at < OLD.opened_at THEN
    RAISE EXCEPTION 'secret_window % can only be closed at a time from opened_at to now()', OLD.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'secret_window_close_is_final';
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION runtime.secret_window_close_only() FROM PUBLIC;
DROP TRIGGER IF EXISTS secret_window_close_only ON runtime.secret_window;
CREATE TRIGGER secret_window_close_only BEFORE UPDATE ON runtime.secret_window
  FOR EACH ROW EXECUTE FUNCTION runtime.secret_window_close_only();

CREATE UNIQUE INDEX IF NOT EXISTS secret_window_one_open
  ON runtime.secret_window (user_id, agent_id, secret_id, vm_id) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS secret_window_open_by_vm
  ON runtime.secret_window (user_id, vm_id) WHERE closed_at IS NULL;

ALTER TABLE runtime.secret_window OWNER TO runtime_owner;
ALTER FUNCTION runtime.secret_window_close_only() OWNER TO runtime_owner;
ALTER TABLE runtime.secret_window ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.secret_window FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.secret_window;
CREATE POLICY tenant_isolation ON runtime.secret_window
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

REVOKE ALL ON runtime.secret_window FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'policy_owner') THEN
    GRANT USAGE ON SCHEMA runtime TO policy_owner;
    GRANT SELECT ON runtime.secret_window TO policy_owner;
    GRANT INSERT (id, user_id, agent_id, secret_id, vm_id, task_id, exec_id, expires_at)
      ON runtime.secret_window TO policy_owner;
    GRANT UPDATE (closed_at) ON runtime.secret_window TO policy_owner;
    GRANT SELECT (ask_each_time) ON runtime.user_secret TO policy_owner;
  END IF;
END
$$;
