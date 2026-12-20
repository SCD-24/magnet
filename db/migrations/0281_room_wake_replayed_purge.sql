CREATE TABLE IF NOT EXISTS runtime.room_wake_replayed (
  user_id public.ulid NOT NULL,
  pause_id public.ulid NOT NULL,
  source_event_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  room_id public.ulid NOT NULL,
  replayed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, pause_id, source_event_id, agent_id)
);
CREATE INDEX IF NOT EXISTS room_wake_replayed_room_idx
  ON runtime.room_wake_replayed (user_id, room_id);

ALTER TABLE runtime.room_wake_replayed OWNER TO runtime_owner;
ALTER TABLE runtime.room_wake_replayed ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.room_wake_replayed FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.room_wake_replayed;
CREATE POLICY tenant_isolation ON runtime.room_wake_replayed
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (user_id = current_setting('app.user_id', true));

GRANT SELECT, INSERT ON runtime.room_wake_replayed TO runtime_service;

CREATE OR REPLACE FUNCTION runtime.purge_room(p_room_id public.ulid, p_event_id public.ulid)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public
AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_archived timestamptz;
BEGIN
  SELECT r.archived_at INTO v_archived FROM runtime.room r
  WHERE r.id = p_room_id AND r.user_id = v_user FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF v_archived IS NULL THEN RETURN 'not_archived'; END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended('thread-state:' || v_user || ':' || p_room_id::text, 0));
  DELETE FROM runtime.agent_message WHERE room_id = p_room_id AND user_id = v_user;
  DELETE FROM history.interaction_turn WHERE thread_id = p_room_id AND user_id = v_user;
  DELETE FROM runtime.thread_state WHERE thread_id = p_room_id AND user_id = v_user;
  DELETE FROM runtime.room_wake_replayed WHERE room_id = p_room_id AND user_id = v_user;
  DELETE FROM runtime.room WHERE id = p_room_id AND user_id = v_user;
  INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id,
    source, trust)
  VALUES (p_event_id, NULL, NULL, 'room.deleted',
    jsonb_build_object('room_id', p_room_id), now(), v_user, 'platform-api', 'system');
  RETURN 'deleted';
END
$$;
ALTER FUNCTION runtime.purge_room(public.ulid, public.ulid) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.purge_room(public.ulid, public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.purge_room(public.ulid, public.ulid) TO platform_api_rooms;
