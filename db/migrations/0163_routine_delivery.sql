-- Owning component: operational-store (routine delivery; additive, idempotent).
-- A routine's result is posted where the user chose: their chat with the agent (`chat`, the
-- default, so every existing routine keeps posting there), a room (`room`, named by
-- delivery_room_id) or run history only (`runs`). The routines store keeps delivery_room_id NULL
-- unless delivery is `room`, and checks that the room is the user's and the agent a member.
ALTER TABLE scheduling.routine
  ADD COLUMN IF NOT EXISTS delivery text NOT NULL DEFAULT 'chat'
    CHECK (delivery IN ('chat', 'room', 'runs'));
ALTER TABLE scheduling.routine ADD COLUMN IF NOT EXISTS delivery_room_id public.ulid;

ALTER TABLE scheduling.routine DROP CONSTRAINT IF EXISTS routine_room_needs_room_id;
ALTER TABLE scheduling.routine ADD CONSTRAINT routine_room_needs_room_id
  CHECK (delivery <> 'room' OR delivery_room_id IS NOT NULL);

-- platform-api validates a room delivery: the room must be the user's and the agent a member.
-- Row-level security on both tables (0030) still limits the rows to the current app.user_id.
GRANT SELECT (id, user_id, archived_at) ON runtime.room TO platform_api_routines;
GRANT SELECT (room_id, user_id, agent_id) ON runtime.room_member TO platform_api_routines;

-- Agent Runtime resolves where a routine run delivers when it starts the task. Read access is
-- limited to the columns that needs; tenant_isolation (0029) applies to every role, so only the
-- current app.user_id's routines are visible.
GRANT USAGE ON SCHEMA scheduling TO runtime_service;
GRANT SELECT (id, user_id, agent_id, name, delivery, delivery_room_id)
  ON scheduling.routine TO runtime_service;
