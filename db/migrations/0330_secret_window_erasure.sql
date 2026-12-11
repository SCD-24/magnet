-- Owning component: operational-store (agent and user delete also remove secret windows and exec
-- end markers; additive, idempotent apart from the CREATE OR REPLACE of two functions, each copied
-- from its newest definition with every statement kept).
-- Refs #45 (follow-up to 0324 and 0329). runtime.secret_window (0324) and runtime.secret_exec_end
-- (0329) hold a user_id (a window also an agent_id, a VM id, a task id and an exec id). Neither
-- cascades from registry."user" (no foreign key to it, on purpose), and the Policy Guard may not
-- delete from either, so without this change an erased account or a purged agent left those rows
-- behind. Account erasure removes a user's rows through the user delete (stage 8, the AFTER DELETE
-- triggers) and an agent's through registry.purge_agent (stage 3); both now cover these tables.
-- 1. registry.purge_agent, re-created from its newest definition (0282): it also deletes the
--    agent's runtime.secret_window rows (any state, open or closed). registry_owner gets SELECT on
--    the two columns the WHERE clause reads and DELETE on the table (USAGE on schema runtime is
--    already granted, 0282). secret_exec_end names no agent, so an agent purge leaves it; the
--    markers go with the user.
-- 2. runtime.purge_user_dev_settings (user delete trigger), re-created from its newest definition
--    (0282): it also deletes the user's runtime.secret_window and runtime.secret_exec_end rows. It
--    runs as runtime_owner, which owns both tables, with app.user_id set to the deleted user, so
--    row-level security admits exactly that user's rows.
-- A secret's own delete already removes that secret's windows (0324, ON DELETE CASCADE).
-- Kept: nothing of a deleted user or agent in these two tables.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

GRANT USAGE ON SCHEMA runtime TO registry_owner;
GRANT SELECT (user_id, agent_id), DELETE ON runtime.thread_state TO registry_owner;
GRANT SELECT (user_id, agent_id), DELETE ON runtime.secret_window TO registry_owner;

-- 1. registry.purge_agent(agent, event) -> 'deleted' | 'not_found' | 'not_archived'.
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

-- 2. User delete: the body of 0282 plus the user's secret windows and exec end markers.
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
  DELETE FROM runtime.thread_state WHERE user_id = OLD.id;
  DELETE FROM runtime.feedback_report WHERE user_id = OLD.id;
  DELETE FROM runtime.room_wake_replayed WHERE user_id = OLD.id;
  DELETE FROM runtime.secret_window WHERE user_id = OLD.id;
  DELETE FROM runtime.secret_exec_end WHERE user_id = OLD.id;
  PERFORM set_config('app.user_id', coalesce(v_previous, ''), true);
  RETURN OLD;
END
$$;
ALTER FUNCTION runtime.purge_user_dev_settings() OWNER TO runtime_owner;
REVOKE ALL ON FUNCTION runtime.purge_user_dev_settings() FROM PUBLIC;
