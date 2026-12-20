DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'platform_api_rooms') THEN
    CREATE ROLE platform_api_rooms NOLOGIN;
  END IF;
  -- Keep SET (tests SET ROLE into it) but drop INHERIT, as for the other service roles.
  IF pg_has_role(current_user, 'platform_api_rooms', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT platform_api_rooms TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS runtime.room (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 80),
  lead_agent_id public.ulid,
  archived_at timestamptz,
  version int NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id)
);
CREATE INDEX IF NOT EXISTS room_user_idx ON runtime.room (user_id, id DESC);

CREATE TABLE IF NOT EXISTS runtime.room_member (
  room_id public.ulid NOT NULL,
  user_id public.ulid NOT NULL,
  agent_id public.ulid NOT NULL,
  wake text NOT NULL DEFAULT 'mention' CHECK (wake IN ('mention', 'all')),
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, agent_id),
  FOREIGN KEY (room_id, user_id) REFERENCES runtime.room (id, user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS room_member_agent_idx
  ON runtime.room_member (user_id, agent_id, room_id);

ALTER TABLE runtime.room OWNER TO runtime_owner;
ALTER TABLE runtime.room_member OWNER TO runtime_owner;

ALTER TABLE runtime.room ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.room FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.room;
CREATE POLICY tenant_isolation ON runtime.room
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (
    user_id = current_setting('app.user_id', true)
    AND (
      lead_agent_id IS NULL
      OR lead_agent_id IN (
        SELECT id FROM registry.agent WHERE owner_id = current_setting('app.user_id', true))
    )
  );

ALTER TABLE runtime.room_member ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.room_member FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.room_member;
CREATE POLICY tenant_isolation ON runtime.room_member
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (
    user_id = current_setting('app.user_id', true)
    AND agent_id IN (
      SELECT id FROM registry.agent WHERE owner_id = current_setting('app.user_id', true))
  );

CREATE OR REPLACE FUNCTION runtime.room_member_limit() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM runtime.room WHERE id = NEW.room_id FOR NO KEY UPDATE;
  IF (SELECT count(*) FROM runtime.room_member WHERE room_id = NEW.room_id) >= 8 THEN
    RAISE EXCEPTION 'room % already has the maximum of 8 agent members', NEW.room_id
      USING ERRCODE = '23514', CONSTRAINT = 'room_member_max_8';
  END IF;
  RETURN NEW;
END
$$;
DROP TRIGGER IF EXISTS room_member_limit ON runtime.room_member;
CREATE TRIGGER room_member_limit BEFORE INSERT ON runtime.room_member
  FOR EACH ROW EXECUTE FUNCTION runtime.room_member_limit();

CREATE OR REPLACE FUNCTION runtime.room_lead_is_member() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Re-read the room: it may have been changed or deleted since this event was queued.
  IF EXISTS (
    SELECT 1 FROM runtime.room WHERE id = NEW.id AND lead_agent_id IS NOT NULL
  ) AND NOT EXISTS (
    SELECT 1 FROM runtime.room r
    JOIN runtime.room_member m ON m.room_id = r.id AND m.agent_id = r.lead_agent_id
    WHERE r.id = NEW.id
  ) THEN
    RAISE EXCEPTION 'lead agent % is not a member of room %', NEW.lead_agent_id, NEW.id
      USING ERRCODE = '23514', CONSTRAINT = 'room_lead_is_member';
  END IF;
  RETURN NULL;
END
$$;
DROP TRIGGER IF EXISTS room_lead_is_member ON runtime.room;
CREATE CONSTRAINT TRIGGER room_lead_is_member
  AFTER INSERT OR UPDATE OF lead_agent_id ON runtime.room
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION runtime.room_lead_is_member();

CREATE OR REPLACE FUNCTION runtime.room_member_keeps_lead() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM runtime.room
    WHERE id = OLD.room_id AND lead_agent_id = OLD.agent_id
  ) AND NOT EXISTS (
    SELECT 1 FROM runtime.room_member
    WHERE room_id = OLD.room_id AND agent_id = OLD.agent_id
  ) THEN
    RAISE EXCEPTION 'agent % is the lead of room % and cannot leave it', OLD.agent_id, OLD.room_id
      USING ERRCODE = '23514', CONSTRAINT = 'room_lead_is_member';
  END IF;
  RETURN NULL;
END
$$;
DROP TRIGGER IF EXISTS room_member_keeps_lead ON runtime.room_member;
CREATE CONSTRAINT TRIGGER room_member_keeps_lead
  AFTER DELETE ON runtime.room_member
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION runtime.room_member_keeps_lead();

GRANT USAGE ON SCHEMA runtime TO platform_api_rooms;
GRANT USAGE ON SCHEMA registry TO platform_api_rooms, runtime_service;
GRANT SELECT (id, owner_id) ON registry.agent TO platform_api_rooms, runtime_service;
GRANT SELECT ON runtime.room, runtime.room_member TO platform_api_reader, runtime_service;
GRANT SELECT, INSERT, DELETE ON runtime.room, runtime.room_member TO platform_api_rooms;
GRANT UPDATE (title, lead_agent_id, archived_at, version) ON runtime.room TO platform_api_rooms;
GRANT UPDATE (wake) ON runtime.room_member TO platform_api_rooms;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_platform_api') THEN
    GRANT platform_api_rooms TO magnet_platform_api;
  END IF;
END
$$;
