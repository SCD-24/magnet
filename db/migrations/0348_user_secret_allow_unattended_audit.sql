SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION runtime.user_secret_unattended_audit()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime
AS $fn$
DECLARE
  v_from boolean;
BEGIN
  v_from := CASE TG_OP WHEN 'UPDATE' THEN OLD.allow_unattended ELSE false END;
  IF NEW.allow_unattended IS NOT DISTINCT FROM v_from THEN
    RETURN NULL;
  END IF;
  INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id,
    source, trust)
  VALUES (runtime.plan_new_id(), NULL, NULL, 'policy.secret_allow_unattended_changed',
    jsonb_build_object(
      'name', NEW.name,
      'host', NEW.host,
      'from', v_from,
      'to', NEW.allow_unattended,
      'changed_by', NULLIF(pg_catalog.current_setting('app.user_id', true), '')),
    pg_catalog.now(), NEW.user_id, 'operational-store', 'system');
  RETURN NULL;
END
$fn$;
ALTER FUNCTION runtime.user_secret_unattended_audit() OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.user_secret_unattended_audit() FROM PUBLIC;

DROP TRIGGER IF EXISTS user_secret_unattended_audit ON runtime.user_secret;
CREATE TRIGGER user_secret_unattended_audit
  AFTER UPDATE OF allow_unattended ON runtime.user_secret
  FOR EACH ROW WHEN (OLD.allow_unattended IS DISTINCT FROM NEW.allow_unattended)
  EXECUTE FUNCTION runtime.user_secret_unattended_audit();

DROP TRIGGER IF EXISTS user_secret_unattended_audit_insert ON runtime.user_secret;
CREATE TRIGGER user_secret_unattended_audit_insert
  AFTER INSERT ON runtime.user_secret
  FOR EACH ROW WHEN (NEW.allow_unattended)
  EXECUTE FUNCTION runtime.user_secret_unattended_audit();

DROP POLICY IF EXISTS runtime_owner_insert_types ON event_log.event;
CREATE POLICY runtime_owner_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO runtime_owner
  WITH CHECK (
    current_user <> 'runtime_owner'
    OR (type = 'work_item.transitioned' AND trust = 'system' AND source = 'agent-runtime')
    OR (type = 'room.deleted' AND trust = 'system' AND source = 'platform-api')
    OR (type = 'policy.secret_allow_unattended_changed' AND trust = 'system'
        AND source = 'operational-store')
  );
