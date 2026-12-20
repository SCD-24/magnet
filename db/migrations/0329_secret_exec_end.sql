CREATE TABLE IF NOT EXISTS runtime.secret_exec_end (
  user_id public.ulid NOT NULL,
  task_id public.ulid NOT NULL,
  exec_id text NOT NULL CHECK (char_length(exec_id) BETWEEN 1 AND 128),
  ended_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, task_id, exec_id)
);

ALTER TABLE runtime.secret_exec_end OWNER TO runtime_owner;
ALTER TABLE runtime.secret_exec_end ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.secret_exec_end FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.secret_exec_end;
CREATE POLICY tenant_isolation ON runtime.secret_exec_end
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

REVOKE ALL ON runtime.secret_exec_end FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'policy_owner') THEN
    GRANT USAGE ON SCHEMA runtime TO policy_owner;
    GRANT SELECT ON runtime.secret_exec_end TO policy_owner;
    GRANT INSERT (user_id, task_id, exec_id) ON runtime.secret_exec_end TO policy_owner;
  END IF;
END
$$;
