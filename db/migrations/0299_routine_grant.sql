CREATE TABLE IF NOT EXISTS scheduling.routine_grant (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  routine_id public.ulid NOT NULL REFERENCES scheduling.routine (id) ON DELETE CASCADE,
  spec_hash text NOT NULL CHECK (spec_hash ~ '^[0-9a-f]{64}$'),
  created_at bigint NOT NULL CHECK (created_at >= 0),
  expires_at bigint NOT NULL,
  commands jsonb NOT NULL CHECK (jsonb_typeof(commands) = 'array'
                                 AND jsonb_array_length(commands) BETWEEN 1 AND 32),
  hosts jsonb NOT NULL CHECK (jsonb_typeof(hosts) = 'array' AND jsonb_array_length(hosts) <= 32),
  limits jsonb NOT NULL CHECK (jsonb_typeof(limits) = 'object'),
  revoked_at bigint CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  CONSTRAINT routine_grant_ttl CHECK (expires_at > created_at AND expires_at - created_at <= 2592000)
);
CREATE UNIQUE INDEX IF NOT EXISTS routine_grant_active_idx
  ON scheduling.routine_grant (routine_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS routine_grant_user_idx
  ON scheduling.routine_grant (user_id, routine_id, id DESC);

CREATE OR REPLACE FUNCTION scheduling.routine_grant_revoke_once() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $fn$
BEGIN
  IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL THEN
    RAISE EXCEPTION 'routine_grant_revoked_at_is_set_once' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $fn$;
ALTER FUNCTION scheduling.routine_grant_revoke_once() OWNER TO scheduling_owner;
REVOKE ALL ON FUNCTION scheduling.routine_grant_revoke_once() FROM PUBLIC;

ALTER TABLE scheduling.routine_grant OWNER TO scheduling_owner;
DROP TRIGGER IF EXISTS routine_grant_revoke_once ON scheduling.routine_grant;
CREATE TRIGGER routine_grant_revoke_once
  BEFORE UPDATE OF revoked_at ON scheduling.routine_grant
  FOR EACH ROW EXECUTE FUNCTION scheduling.routine_grant_revoke_once();
ALTER TABLE scheduling.routine_grant ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduling.routine_grant FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON scheduling.routine_grant;
CREATE POLICY tenant_isolation ON scheduling.routine_grant
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (
    user_id = current_setting('app.user_id', true)
    AND routine_id IN (
      SELECT id FROM scheduling.routine WHERE user_id = current_setting('app.user_id', true))
  );

GRANT SELECT, INSERT ON scheduling.routine_grant TO platform_api_routines;
GRANT UPDATE (revoked_at) ON scheduling.routine_grant TO platform_api_routines;
