ALTER TABLE scheduling.routine
  ADD COLUMN IF NOT EXISTS delivery text NOT NULL DEFAULT 'chat'
    CHECK (delivery IN ('chat', 'room', 'runs'));
ALTER TABLE scheduling.routine ADD COLUMN IF NOT EXISTS delivery_room_id public.ulid;

ALTER TABLE scheduling.routine DROP CONSTRAINT IF EXISTS routine_room_needs_room_id;
ALTER TABLE scheduling.routine ADD CONSTRAINT routine_room_needs_room_id
  CHECK (delivery <> 'room' OR delivery_room_id IS NOT NULL);

GRANT SELECT (id, user_id, archived_at) ON runtime.room TO platform_api_routines;
GRANT SELECT (room_id, user_id, agent_id) ON runtime.room_member TO platform_api_routines;

GRANT USAGE ON SCHEMA scheduling TO runtime_service;
GRANT SELECT (id, user_id, agent_id, name, delivery, delivery_room_id)
  ON scheduling.routine TO runtime_service;
