SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS event_user_secret_unattended_idx
  ON event_log.event (user_id, (COALESCE(payload->>'secret', payload->>'name')), id)
  WHERE type IN ('policy.secret_unattended_window', 'policy.secret_allow_unattended_changed');

CREATE OR REPLACE FUNCTION event_log.secret_unattended_activity(
  p_name text, p_host text, p_since timestamptz, p_before text, p_limit integer)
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
     AND COALESCE(e.payload->>'secret', e.payload->>'name') = p_name
     AND e.payload->>'host' = p_host
     AND e.occurred_at >= p_since
     AND e.id < COALESCE(p_before, 'ZZZZZZZZZZZZZZZZZZZZZZZZZZ')
   ORDER BY e.id DESC
   LIMIT LEAST(GREATEST(p_limit, 0), 51)
$$;
ALTER FUNCTION event_log.secret_unattended_activity(text, text, timestamptz, text, integer)
  OWNER TO event_log_owner;
REVOKE ALL ON FUNCTION event_log.secret_unattended_activity(text, text, timestamptz, text, integer)
  FROM PUBLIC;
GRANT USAGE ON SCHEMA event_log TO platform_api_secrets;
GRANT EXECUTE ON FUNCTION event_log.secret_unattended_activity(text, text, timestamptz, text, integer)
  TO platform_api_secrets;

CREATE OR REPLACE FUNCTION scheduling.routine_names(p_ids text[])
RETURNS TABLE (id text, name text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, scheduling
AS $$
  SELECT r.id::text, r.name
    FROM scheduling.routine r
   WHERE r.user_id = NULLIF(current_setting('app.user_id', true), '')
     AND r.id::text = ANY (p_ids[1:51])
$$;
ALTER FUNCTION scheduling.routine_names(text[]) OWNER TO scheduling_owner;
REVOKE ALL ON FUNCTION scheduling.routine_names(text[]) FROM PUBLIC;
GRANT USAGE ON SCHEMA scheduling TO platform_api_secrets;
GRANT EXECUTE ON FUNCTION scheduling.routine_names(text[]) TO platform_api_secrets;
