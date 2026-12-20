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
