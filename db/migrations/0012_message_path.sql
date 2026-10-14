-- Owning component: operational-store (message path: event stream, dedupe, cursor; additive).

-- Notify subscribers of each new event. Only id and user_id are sent; never payload content.
CREATE OR REPLACE FUNCTION event_log.notify_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('event_log', json_build_object('id', NEW.id, 'user_id', NEW.user_id)::text);
  RETURN NEW;
END
$$;
ALTER FUNCTION event_log.notify_event() OWNER TO event_log_owner;

DROP TRIGGER IF EXISTS event_notify ON event_log.event;
CREATE TRIGGER event_notify
  AFTER INSERT ON event_log.event
  FOR EACH ROW EXECUTE FUNCTION event_log.notify_event();

CREATE INDEX IF NOT EXISTS event_user_id_id_idx ON event_log.event (user_id, id);
CREATE INDEX IF NOT EXISTS event_task_id_idx ON event_log.event (task_id);
CREATE INDEX IF NOT EXISTS event_thread_id_idx ON event_log.event ((payload->>'threadId'));

-- One task per (source event, owner agent): redelivered events do not duplicate tasks.
ALTER TABLE runtime.task ADD COLUMN IF NOT EXISTS source_event_id public.ulid;
CREATE UNIQUE INDEX IF NOT EXISTS task_source_event_owner_key
  ON runtime.task (source_event_id, owner_agent_id);

-- Subscriber position. Holds no tenant data, so it has no RLS.
CREATE TABLE IF NOT EXISTS runtime.subscription_cursor (
  name text PRIMARY KEY,
  last_event_id public.ulid,
  updated_at timestamptz
);
ALTER TABLE runtime.subscription_cursor OWNER TO runtime_owner;
GRANT SELECT, INSERT, UPDATE ON runtime.subscription_cursor TO runtime_service;

-- Idempotent turn writes, and the history read path.
ALTER TABLE history.interaction_turn ADD COLUMN IF NOT EXISTS task_id public.ulid;
CREATE UNIQUE INDEX IF NOT EXISTS interaction_turn_task_role_key
  ON history.interaction_turn (task_id, role);
CREATE INDEX IF NOT EXISTS interaction_turn_thread_idx
  ON history.interaction_turn (user_id, thread_id, created_at);
