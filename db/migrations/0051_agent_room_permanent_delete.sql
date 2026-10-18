-- Owning component: operational-store (permanent delete of an archived agent or room, issue #297;
-- additive, idempotent). No new role and no new table grant to any service role: each purge
-- is one SECURITY DEFINER function that re-checks the tenant (current_setting('app.user_id'), so
-- FORCE RLS still applies to its owner) and that the row is archived, deletes the rows the owner
-- may delete, and appends one system event as the audit record. The event log stays append-only:
-- earlier events about the agent or room are retained (their ids only; agent message text lives
-- in runtime.agent_message and is deleted with a room).

-- The definition table is immutable. A purge of the owning agent is the one allowed delete: it
-- marks its own transaction with a setting that only the purge function sets, and no service role
-- holds DELETE on the table.
CREATE OR REPLACE FUNCTION registry.agent_definition_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF current_setting('registry.purging_agent', true) = OLD.agent_id::text THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'registry.agent_definition rows cannot be deleted';
  END IF;
  IF NEW.spec IS DISTINCT FROM OLD.spec OR NEW.version IS DISTINCT FROM OLD.version THEN
    RAISE EXCEPTION 'registry.agent_definition spec and version are immutable';
  END IF;
  RETURN NEW;
END
$$;

-- The purge functions append the audit event as their owner.
GRANT USAGE ON SCHEMA event_log TO registry_owner, runtime_owner;
GRANT INSERT ON event_log.event TO registry_owner, runtime_owner;
-- A room purge also removes the room's agent messages and history turns.
GRANT USAGE ON SCHEMA history TO runtime_owner;
GRANT SELECT, DELETE ON history.interaction_turn TO runtime_owner;

-- registry.purge_agent(agent, event) -> 'deleted' | 'not_found' | 'not_archived'.
-- 'not_found' covers an unknown agent, one owned by another user and one already purged.
CREATE OR REPLACE FUNCTION registry.purge_agent(p_agent_id public.ulid, p_event_id public.ulid)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, registry, public
AS $$
DECLARE
  v_user text := current_setting('app.user_id', true);
  v_status text;
BEGIN
  SELECT a.status INTO v_status FROM registry.agent a
  WHERE a.id = p_agent_id AND a.owner_id = v_user FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF v_status IS DISTINCT FROM 'archived' THEN RETURN 'not_archived'; END IF;
  PERFORM set_config('registry.purging_agent', p_agent_id::text, true);
  DELETE FROM registry.handle WHERE agent_id = p_agent_id AND owner_id = v_user;
  DELETE FROM registry.agent_notification_prefs WHERE agent_id = p_agent_id;
  DELETE FROM registry.deployment WHERE agent_id = p_agent_id AND owner_id = v_user;
  DELETE FROM registry.definition_eval WHERE agent_id = p_agent_id AND owner_id = v_user;
  UPDATE registry.agent_request SET created_agent_id = NULL
    WHERE created_agent_id = p_agent_id AND user_id = v_user;
  DELETE FROM registry.agent_request WHERE requested_by_agent_id = p_agent_id AND user_id = v_user;
  DELETE FROM registry.agent_definition WHERE agent_id = p_agent_id;
  DELETE FROM registry.agent WHERE id = p_agent_id AND owner_id = v_user;
  PERFORM set_config('registry.purging_agent', '', true);
  INSERT INTO event_log.event (id, agent_id, task_id, type, payload, occurred_at, user_id,
    source, trust)
  VALUES (p_event_id, p_agent_id, NULL, 'agent.deleted',
    jsonb_build_object('agent_id', p_agent_id), now(), v_user, 'agent-registry', 'system');
  RETURN 'deleted';
END
$$;
ALTER FUNCTION registry.purge_agent(public.ulid, public.ulid) OWNER TO registry_owner;
REVOKE ALL ON FUNCTION registry.purge_agent(public.ulid, public.ulid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION registry.purge_agent(public.ulid, public.ulid) TO registry_service;

-- runtime.purge_room(room, event) -> 'deleted' | 'not_found' | 'not_archived'. The members go
-- with the room (ON DELETE CASCADE); its agent messages and history turns (thread id = room id)
-- are deleted too.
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
  DELETE FROM runtime.agent_message WHERE room_id = p_room_id AND user_id = v_user;
  DELETE FROM history.interaction_turn WHERE thread_id = p_room_id AND user_id = v_user;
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
