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
      'secret_id', NEW.id::text,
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

CREATE INDEX IF NOT EXISTS event_user_secret_id_unattended_idx
  ON event_log.event (user_id, (payload->>'secret_id'), id)
  WHERE type IN ('policy.secret_unattended_window', 'policy.secret_allow_unattended_changed');

DROP FUNCTION IF EXISTS event_log.secret_unattended_activity(
  text, text, timestamptz, text, integer);

CREATE OR REPLACE FUNCTION event_log.secret_unattended_activity(
  p_secret_id text, p_name text, p_host text, p_since timestamptz, p_before text,
  p_limit integer)
RETURNS TABLE (
  id text, kind text, occurred_at timestamptz, host text,
  routine_id text, command_hash text, turned_on boolean, changed_by text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, event_log
AS $$
  SELECT e.id::text,
         CASE e.type WHEN 'policy.secret_unattended_window' THEN 'used' ELSE 'changed' END,
         e.occurred_at,
         e.payload->>'host',
         CASE WHEN e.type = 'policy.secret_unattended_window' THEN e.payload->>'routine_id' END,
         CASE WHEN e.type = 'policy.secret_unattended_window'
                   AND e.payload->>'action_hash' ~ '^[0-9a-f]{8}'
              THEN left(e.payload->>'action_hash', 8) END,
         CASE WHEN e.type = 'policy.secret_allow_unattended_changed'
              THEN (e.payload->>'to') = 'true' END,
         CASE WHEN e.type = 'policy.secret_allow_unattended_changed'
              THEN e.payload->>'changed_by' END
    FROM event_log.event e
   WHERE e.user_id = NULLIF(current_setting('app.user_id', true), '')
     AND e.type IN ('policy.secret_unattended_window', 'policy.secret_allow_unattended_changed')
     AND e.trust = 'system'
     AND e.source IN ('policy-guard', 'operational-store')
     AND (
       e.payload->>'secret_id' = p_secret_id
       OR (e.payload->>'secret_id' IS NULL
           AND COALESCE(e.payload->>'secret', e.payload->>'name') = p_name
           AND e.payload->>'host' = p_host
           AND e.occurred_at >= p_since)
     )
     AND e.id < COALESCE(p_before, 'ZZZZZZZZZZZZZZZZZZZZZZZZZZ')
   ORDER BY e.id DESC
   LIMIT LEAST(GREATEST(p_limit, 0), 51)
$$;
ALTER FUNCTION event_log.secret_unattended_activity(
  text, text, text, timestamptz, text, integer) OWNER TO event_log_owner;
REVOKE ALL ON FUNCTION event_log.secret_unattended_activity(
  text, text, text, timestamptz, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION event_log.secret_unattended_activity(
  text, text, text, timestamptz, text, integer) TO platform_api_secrets;
