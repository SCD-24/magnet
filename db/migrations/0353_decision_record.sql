SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_worker_decision') THEN
    CREATE ROLE agent_worker_decision NOLOGIN;
  END IF;
  IF pg_has_role(current_user, 'agent_worker_decision', 'USAGE')
     AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    GRANT agent_worker_decision TO CURRENT_USER WITH INHERIT FALSE, SET TRUE;
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION runtime.decision_taint_ok(p_taint text[])
RETURNS boolean
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT p_taint IS NOT NULL
    AND cardinality(p_taint) <= 8
    AND array_position(p_taint, NULL) IS NULL
    AND coalesce((SELECT bool_and(char_length(l) BETWEEN 1 AND 32) FROM unnest(p_taint) AS l), true)
$$;
ALTER FUNCTION runtime.decision_taint_ok(text[]) OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.decision_taint_ok(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION runtime.decision_taint_ok(text[]) TO agent_worker_decision;

CREATE TABLE IF NOT EXISTS runtime.decision_record (
  id public.ulid PRIMARY KEY,
  user_id public.ulid NOT NULL,
  thread_id public.ulid NOT NULL,
  agent_id public.ulid,
  text text NOT NULL,
  taint text[] NOT NULL,
  source text NOT NULL DEFAULT 'agent',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT decision_record_text_ck CHECK (char_length(text) BETWEEN 1 AND 1000),
  CONSTRAINT decision_record_taint_ck CHECK (runtime.decision_taint_ok(taint)),
  CONSTRAINT decision_record_source_ck CHECK (source IN ('agent', 'user')),
  CONSTRAINT decision_record_agent_ck CHECK (source <> 'agent' OR agent_id IS NOT NULL),
  CONSTRAINT decision_record_user_clean_ck CHECK (source <> 'user' OR cardinality(taint) = 0)
);
CREATE INDEX IF NOT EXISTS decision_record_thread_idx
  ON runtime.decision_record (user_id, thread_id, created_at, id);
CREATE INDEX IF NOT EXISTS decision_record_agent_idx
  ON runtime.decision_record (user_id, agent_id) WHERE agent_id IS NOT NULL;

ALTER TABLE runtime.decision_record OWNER TO runtime_owner;
ALTER TABLE runtime.decision_record ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime.decision_record FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON runtime.decision_record;
CREATE POLICY tenant_isolation ON runtime.decision_record
  USING (user_id = current_setting('app.user_id', true))
  WITH CHECK (
    user_id = current_setting('app.user_id', true)
    AND (
      agent_id IS NULL
      OR agent_id IN (
        SELECT id FROM registry.agent WHERE owner_id = current_setting('app.user_id', true))
    )
  );
DROP POLICY IF EXISTS worker_agent_source ON runtime.decision_record;
CREATE POLICY worker_agent_source ON runtime.decision_record AS RESTRICTIVE FOR INSERT
  TO agent_worker_decision
  WITH CHECK (source = 'agent' AND agent_id IS NOT NULL);

CREATE OR REPLACE FUNCTION event_log.room_purged(p_room_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, event_log, public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM event_log.event e
    WHERE e.user_id = current_setting('app.user_id', true)
      AND e.type LIKE 'room.%' AND e.type = 'room.deleted'
      AND e.payload->>'room_id' = p_room_id)
$$;
ALTER FUNCTION event_log.room_purged(text) OWNER TO event_log_owner;
REVOKE ALL ON FUNCTION event_log.room_purged(text) FROM PUBLIC;
GRANT USAGE ON SCHEMA event_log TO agent_worker_decision, runtime_owner;
GRANT EXECUTE ON FUNCTION event_log.room_purged(text) TO agent_worker_decision, runtime_owner;

CREATE OR REPLACE FUNCTION runtime.decision_record_cap()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
DECLARE
  v_live integer;
  v_status text;
  v_agent_archived timestamptz;
  v_room_archived timestamptz;
  v_room boolean;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(
    hashtextextended('thread-state:' || NEW.user_id || ':' || NEW.thread_id, 0));
  IF NEW.agent_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock_shared(
      hashtextextended('thread-state-agent:' || NEW.user_id || ':' || NEW.agent_id, 0));
    SELECT a.status, a.archived_at INTO v_status, v_agent_archived
    FROM registry.agent a WHERE a.id = NEW.agent_id AND a.owner_id = NEW.user_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'decision record: the agent does not exist'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF v_status IS NOT DISTINCT FROM 'archived' OR v_agent_archived IS NOT NULL THEN
      RAISE EXCEPTION 'decision record: the agent is archived'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'decision_record_agent_live',
          TABLE = 'decision_record', SCHEMA = 'runtime';
    END IF;
  END IF;
  SELECT true, r.archived_at INTO v_room, v_room_archived
  FROM runtime.room r WHERE r.id = NEW.thread_id AND r.user_id = NEW.user_id;
  IF (v_room AND v_room_archived IS NOT NULL) OR (NOT coalesce(v_room, false)
      AND event_log.room_purged(NEW.thread_id)) THEN
    RAISE EXCEPTION 'decision record: the room is archived or deleted'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'decision_record_room_live',
        TABLE = 'decision_record', SCHEMA = 'runtime';
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended('decision-record:' || NEW.user_id || ':' || NEW.thread_id, 0));
  SELECT count(*) INTO v_live FROM runtime.decision_record r
  WHERE r.user_id = NEW.user_id AND r.thread_id = NEW.thread_id;
  IF v_live >= 50 THEN
    RAISE EXCEPTION 'decision record cap: a thread holds at most 50 records'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'decision_record_thread_cap',
        TABLE = 'decision_record', SCHEMA = 'runtime';
  END IF;
  RETURN NEW;
END
$$;
ALTER FUNCTION runtime.decision_record_cap() OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.decision_record_cap() FROM PUBLIC;

DROP TRIGGER IF EXISTS decision_record_cap ON runtime.decision_record;
CREATE TRIGGER decision_record_cap BEFORE INSERT ON runtime.decision_record
  FOR EACH ROW EXECUTE FUNCTION runtime.decision_record_cap();

REVOKE ALL ON runtime.decision_record FROM PUBLIC;
GRANT USAGE ON SCHEMA runtime, registry TO agent_worker_decision;
GRANT SELECT (id, owner_id, status, archived_at) ON registry.agent TO agent_worker_decision;
GRANT SELECT (id, user_id, archived_at) ON runtime.room TO agent_worker_decision;
GRANT SELECT ON runtime.decision_record TO agent_worker_decision;
GRANT INSERT (id, user_id, thread_id, agent_id, text, taint)
  ON runtime.decision_record TO agent_worker_decision;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnet_agent_worker') THEN
    GRANT agent_worker_decision TO magnet_agent_worker;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA runtime TO registry_owner;
GRANT SELECT (thread_id) ON runtime.thread_state TO registry_owner;
GRANT SELECT (user_id, agent_id, thread_id), DELETE ON runtime.decision_record TO registry_owner;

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
  PERFORM pg_advisory_xact_lock(
    hashtextextended('thread-state-agent:' || v_user || ':' || p_agent_id::text, 0));
  PERFORM set_config('registry.purging_agent', p_agent_id::text, true);
  DELETE FROM registry.handle WHERE agent_id = p_agent_id AND owner_id = v_user;
  DELETE FROM registry.agent_notification_prefs WHERE agent_id = p_agent_id;
  DELETE FROM registry.deployment WHERE agent_id = p_agent_id AND owner_id = v_user;
  DELETE FROM registry.definition_eval WHERE agent_id = p_agent_id AND owner_id = v_user;
  UPDATE registry.agent_request SET created_agent_id = NULL
    WHERE created_agent_id = p_agent_id AND user_id = v_user;
  DELETE FROM registry.agent_request WHERE requested_by_agent_id = p_agent_id AND user_id = v_user;
  DELETE FROM policy."grant" WHERE agent_id = p_agent_id AND user_id = v_user;
  DELETE FROM policy.destination_allow WHERE agent_id = p_agent_id AND user_id = v_user;
  DELETE FROM policy.run_grant WHERE agent_id = p_agent_id AND user_id = v_user;
  DELETE FROM policy.agent_gate_override WHERE agent_id = p_agent_id AND user_id = v_user;
  DELETE FROM policy.policy_rule
    WHERE scope = 'agent' AND scope_ref = p_agent_id::text AND user_id = v_user
      AND created_from_approval_id IS NULL AND expires_at IS NULL
      AND ((always_ask AND mode = 'ask' AND conditions IN (
        '{"tool_ref":"files@*:delete"}'::jsonb, '{"tool_ref":"routines@*:delete"}'::jsonb,
        '{"tool_ref":"computer@*:start_program"}'::jsonb))
        OR (((always_ask AND mode = 'ask') OR mode = 'deny')
          AND policy.registry_rule_tool_id(conditions)
            NOT IN ('web_fetch', 'web_search', 'files', 'computer', 'routines', 'skills', 'secrets', 'rooms', 'plan', 'memory', 'resolve_link', 'linkedin_jobs', 'ask_user', 'work_item')));
  DELETE FROM runtime.decision_record
    WHERE user_id = v_user
      AND (agent_id = p_agent_id
        OR thread_id IN (
          SELECT s.thread_id FROM runtime.thread_state s
          WHERE s.agent_id = p_agent_id AND s.user_id = v_user));
  DELETE FROM runtime.thread_state WHERE agent_id = p_agent_id AND user_id = v_user;
  DELETE FROM runtime.secret_window WHERE agent_id = p_agent_id AND user_id = v_user;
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
  DELETE FROM runtime.decision_record WHERE thread_id = p_room_id AND user_id = v_user;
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

CREATE OR REPLACE FUNCTION runtime.purge_user_dev_settings()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, runtime, public, pg_temp
AS $$
DECLARE
  v_previous text := current_setting('app.user_id', true);
BEGIN
  PERFORM set_config('app.user_id', OLD.id::text, true);
  DELETE FROM runtime.plan WHERE user_id = OLD.id;
  DELETE FROM runtime.sub_agent WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_map WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_check WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_check_proposal WHERE user_id = OLD.id;
  DELETE FROM runtime.repo_standard WHERE user_id = OLD.id;
  DELETE FROM runtime.dev_setting WHERE user_id = OLD.id;
  DELETE FROM runtime.work_item WHERE user_id = OLD.id;
  DELETE FROM runtime.decision_record WHERE user_id = OLD.id;
  DELETE FROM runtime.thread_state WHERE user_id = OLD.id;
  DELETE FROM runtime.feedback_report WHERE user_id = OLD.id;
  DELETE FROM runtime.room_wake_replayed WHERE user_id = OLD.id;
  DELETE FROM runtime.secret_window WHERE user_id = OLD.id;
  DELETE FROM runtime.secret_exec_end WHERE user_id = OLD.id;
  DELETE FROM runtime.user_secret_host_generation WHERE user_id = OLD.id;
  DELETE FROM runtime.user_secret_host_resync WHERE user_id = OLD.id;
  PERFORM set_config('app.user_id', coalesce(v_previous, ''), true);
  RETURN OLD;
END
$$;
ALTER FUNCTION runtime.purge_user_dev_settings() OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.purge_user_dev_settings() FROM PUBLIC;
