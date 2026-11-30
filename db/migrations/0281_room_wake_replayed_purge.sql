-- Owning component: operational-store (room pause replay progress, and the room purge also
-- removing the room's thread state; additive, idempotent).
-- 1. runtime.room_wake_replayed: one row per wake a user pause held (room.wake_held, 0279) whose
--    replay on resume has finished, whatever it decided (woken, held again by a newer pause,
--    refused, skipped or given up on). A resume that is read again (cursor lookback, retry,
--    restart) replays only the held wakes without a row, so a finished replay never runs again
--    and a crashed one goes on where it stopped. Tenant-scoped like runtime.room (0030): RLS
--    forced, tenant_isolation on user_id. runtime_service (agent-runtime) reads and inserts rows;
--    nothing updates them, and only runtime.purge_room deletes them (ids only, no text).
-- 2. runtime.purge_room, re-created from its newest definition (0051) with every statement kept:
--    it also deletes the room's runtime.thread_state row (title, goal and compaction summary,
--    0273) and its room_wake_replayed rows. It takes the exclusive per-thread state lock first;
--    agent-runtime (thread-compact-record.ts) takes the shared one with the same key and checks
--    that the room still exists before writing a summary, so a compaction running while the room
--    is purged either writes before the delete or writes nothing.
-- Event log rows of the room (room.paused, room.wake_held and the others) stay: the event log is
-- append-only and keeps ids only (0051).
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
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

-- runtime.purge_room(room, event) -> 'deleted' | 'not_found' | 'not_archived'. The members go
-- with the room (ON DELETE CASCADE); its agent messages, history turns and thread state (thread
-- id = room id) and its replayed-wake rows are deleted too.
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
