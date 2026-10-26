-- Owning component: operational-store (room pause resume audit event; additive, idempotent).
-- Platform API appends room.pause_resumed (user trust, source platform-api) once per pause.
-- The partial unique index makes a double click or race insert once through
-- INSERT ... ON CONFLICT DO NOTHING. The event log stays append-only (event_no_update_delete).
--
-- The INSERT grant and the RESTRICTIVE policy live on a dedicated role, platform_api_room_events,
-- not on platform_api_rooms: a policy binds every role that inherits its target, and the
-- migrator and test owner inherit platform_api_rooms. Platform-api runs SET LOCAL ROLE
-- platform_api_room_events for the insert only. The grants below are INHERIT FALSE, SET TRUE so
-- nothing inherits the role (same as 0012, 0026 and 0027) and only an explicit SET ROLE gains
-- the INSERT.
CREATE UNIQUE INDEX IF NOT EXISTS room_pause_resumed_once_idx
  ON event_log.event (user_id, (payload->>'threadId'), (payload->>'correlationId'))
  WHERE type = 'room.pause_resumed';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_room_events') THEN
    CREATE ROLE platform_api_room_events NOLOGIN;
  END IF;
  IF pg_has_role(current_user, 'platform_api_room_events', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    EXECUTE format('GRANT platform_api_room_events TO %I WITH INHERIT FALSE, SET TRUE', current_user);
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    EXECUTE 'GRANT platform_api_room_events TO magnet_platform_api WITH INHERIT FALSE, SET TRUE';
  END IF;
END
$$;

-- No SELECT on event_log.event, so inserts must not use RETURNING.
GRANT USAGE ON SCHEMA event_log TO platform_api_room_events;
GRANT INSERT ON event_log.event TO platform_api_room_events;
DROP POLICY IF EXISTS platform_api_room_events_insert_types ON event_log.event;
CREATE POLICY platform_api_room_events_insert_types ON event_log.event
  AS RESTRICTIVE FOR INSERT TO platform_api_room_events
  WITH CHECK (type = 'room.pause_resumed' AND trust = 'user' AND source = 'platform-api');
