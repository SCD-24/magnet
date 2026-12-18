-- Owning component: computer-runtime (schema computer; additive, idempotent).
-- Refs #1430 (account erasure, stage 3, infosec review of WP-4b, L1). Builds on 0310 and 0102.
--
-- EraseUserComputers (computer-runtime) destroys every VM of a user, irreversibly, and is called
-- by one workload identity with only a user id. This lets computer-runtime check, before it
-- touches anything, that the user has an erasure request the worker is running.
--
-- computer.erasure_running(user_id): true only when the user has a registry.erasure_request in
-- state 'running' whose grace period has passed. 'running' is stricter than the sign-in block of
-- 0313 (pending or running): a 'pending' request is still inside its 14-day grace period and the
-- user can cancel it, so nothing irreversible may be done for it. A request leaves 'pending'
-- only through the worker's claim, which also requires the grace period to have passed; the
-- grace_until test here is defence in depth. A cancelled or done request, or none, answers false.
-- computer_service gets this one boolean and no read of the request table.
--
-- Same shape as computer.agent_in_room (0318) and computer.task_is_cancelled (0155): SECURITY
-- DEFINER as computer_owner, which gets SELECT on three columns only (user_id, state,
-- grace_until). Rows stay filtered by registry.erasure_request's own tenant_isolation on
-- app.user_id, which the caller sets: without it, or for another user's id, the answer is false
-- (fail closed). USAGE on schema registry for computer_owner was granted in 0102 and is repeated
-- here so this file stands alone.
-- Locks: GRANT and CREATE OR REPLACE FUNCTION take no lock that blocks readers or writers of
-- registry.erasure_request beyond a brief catalog update.
-- Forward-only: a defect is fixed by a later migration, never by editing this file.
SET LOCAL lock_timeout = '5s';

GRANT USAGE ON SCHEMA registry TO computer_owner;
GRANT SELECT (user_id, state, grace_until) ON registry.erasure_request TO computer_owner;

CREATE OR REPLACE FUNCTION computer.erasure_running(p_user_id text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT EXISTS (
    SELECT 1 FROM registry.erasure_request e
    WHERE e.user_id = p_user_id
      AND e.state = 'running'
      AND e.grace_until <= clock_timestamp()
  )
$$;
ALTER FUNCTION computer.erasure_running(text) OWNER TO computer_owner;
REVOKE ALL ON FUNCTION computer.erasure_running(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION computer.erasure_running(text) TO computer_service;
