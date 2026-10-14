-- Owning component: event-log (schema event_log). Append-only.
CREATE TABLE IF NOT EXISTS event_log.event (
  id public.ulid PRIMARY KEY,
  agent_id public.ulid,
  task_id public.ulid,
  type text NOT NULL,
  payload jsonb,
  occurred_at timestamptz NOT NULL,
  user_id public.ulid NOT NULL,
  source text NOT NULL,
  trust text NOT NULL CHECK (trust IN ('user', 'system', 'untrusted'))
);
ALTER TABLE event_log.event OWNER TO event_log_owner;
ALTER TABLE event_log.event ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_log.event FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON event_log.event
  USING (user_id = current_setting('app.user_id', true));

CREATE OR REPLACE FUNCTION event_log.reject_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'event_log.event is append-only';
END
$$;
ALTER FUNCTION event_log.reject_mutation() OWNER TO event_log_owner;

DROP TRIGGER IF EXISTS event_no_update_delete ON event_log.event;
CREATE TRIGGER event_no_update_delete
  BEFORE UPDATE OR DELETE ON event_log.event
  FOR EACH ROW EXECUTE FUNCTION event_log.reject_mutation();

REVOKE UPDATE, DELETE, TRUNCATE ON event_log.event FROM PUBLIC;
