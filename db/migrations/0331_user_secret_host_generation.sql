SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS runtime.user_secret_host_generation (
  user_id text NOT NULL,
  host text NOT NULL CHECK (char_length(host) BETWEEN 1 AND 253),
  generation bigint NOT NULL CHECK (generation > 0),
  PRIMARY KEY (user_id, host)
);

ALTER TABLE runtime.user_secret_host_generation OWNER TO runtime_owner;
ALTER TABLE runtime.user_secret_host_generation ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.user_secret_host_generation FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.user_secret_host_generation;
CREATE POLICY tenant_isolation ON runtime.user_secret_host_generation
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

REVOKE ALL ON runtime.user_secret_host_generation FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON runtime.user_secret_host_generation TO platform_api_secrets;

CREATE OR REPLACE FUNCTION runtime.purge_user_dev_settings()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
DECLARE
  v_previous text := current_setting('app.user_id', true);
BEGIN
  PERFORM set_config('app.user_id', OLD.id::text, true);
  DELETE FROM runtime.plan WHERE user_id = OLD.id;
  DELETE FROM runtime.sub_agent WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_map WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_check WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_check_proposal WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_standard WHERE user_id = OLD.id;
  DELETE FROM runtime.dev_setting WHERE user_id = OLD.id;
  DELETE FROM runtime.work_item WHERE user_id = OLD.id;
  DELETE FROM runtime.thread_state WHERE user_id = OLD.id;
  DELETE FROM runtime.feedback_report WHERE user_id = OLD.id;
  DELETE FROM runtime.room_wake_replayed WHERE user_id = OLD.id;
  DELETE FROM runtime.secret_window WHERE user_id = OLD.id;
  DELETE FROM runtime.secret_exec_end WHERE user_id = OLD.id;
  DELETE FROM runtime.user_secret_host_generation WHERE user_id = OLD.id;
  PERFORM set_config('app.user_id', coalesce(v_previous, ''), true);
  RETURN OLD;
END
$$;
ALTER FUNCTION runtime.purge_user_dev_settings() OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.purge_user_dev_settings() FROM PUBLIC;
