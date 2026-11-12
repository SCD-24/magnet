-- Owning component: operational-store (event_log NOTIFY payload carries the event type; additive).
-- Re-creates event_log.notify_event (0013) so each NOTIFY sends the event type next to the
-- unchanged id and user_id; still never payload content. Listeners skip notifications of types
-- they do not consume without a query; a payload without a type still wakes them.
-- A type longer than 200 bytes is sent as null (a listener then wakes as for an untyped notify),
-- so the payload stays far below NOTIFY's 8000-byte limit.
CREATE OR REPLACE FUNCTION event_log.notify_event() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('event_log', json_build_object(
    'id', NEW.id,
    'user_id', NEW.user_id,
    'type', CASE WHEN octet_length(NEW.type) <= 200 THEN NEW.type END
  )::text);
  RETURN NEW;
END
$$;
ALTER FUNCTION event_log.notify_event() OWNER TO event_log_owner;
